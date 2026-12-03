import {randomUUID} from "node:crypto";
import {Auth} from "firebase-admin/auth";
import {logger} from "firebase-functions";
import {HttpsError} from "firebase-functions/v2/https";
import {AccountMatch} from "../../../shared/account-lookup";
import {
  beneficiaryDocumentSchema,
} from "../../beneficiaries/schemas/beneficiary-schemas";
import {
  NotificationService,
} from "../../notifications/services/notification-service";
import {fromCents, toCents} from "../money";
import {TransferRepository} from "../repositories/transfer-repository";
import {
  transferAccountSchema,
  transferRequestSchema,
} from "../schemas/transfer-schemas";
import {
  CreateTransferInput,
  CreateTransferResult,
  TransferNotification,
  TransferOutcome,
  TransferPayload,
} from "../types/transfer-types";

const UNAVAILABLE = "Account is unavailable.";

/**
 * Requires one destination at the expected document path.
 * @param {AccountMatch[]} matches Destination query matches.
 * @return {AccountMatch} Unique destination with valid ownership.
 */
function uniqueDestination(
  matches: AccountMatch[],
): AccountMatch & {ownerUid: string} {
  if (matches.length === 0) {
    throw new HttpsError("not-found", UNAVAILABLE);
  }
  if (matches.length !== 1 || !matches[0].ownerUid) {
    throw new HttpsError(
      "failed-precondition", "Account data is inconsistent.",
    );
  }
  return {...matches[0], ownerUid: matches[0].ownerUid};
}

/**
 * Validates eligibility separately from monetary integrity.
 * @param {unknown} value Persisted account.
 * @return {number} Available integer cents.
 */
function accountBalance(value: unknown): number {
  const parsed = transferAccountSchema.safeParse(value);
  if (!parsed.success) {
    throw new HttpsError("not-found", UNAVAILABLE);
  }
  const cents = toCents(parsed.data.balance);
  if (cents === null) {
    throw new HttpsError("failed-precondition", "Invalid monetary data.");
  }
  return cents;
}

/**
 * Validates a stored request and compares the normalized operation.
 * @param {unknown} value Stored idempotency document.
 * @param {TransferPayload} payload Current normalized operation.
 * @return {CreateTransferResult} Original successful result.
 */
function replay(
  value: unknown,
  payload: TransferPayload,
): CreateTransferResult {
  const parsed = transferRequestSchema.safeParse(value);
  if (!parsed.success ||
    toCents(parsed.data.result.amount) !== parsed.data.payload.amountCents) {
    throw new Error("Invalid transfer request record.");
  }
  const original = parsed.data.payload;
  if (original.sourceAccountId !== payload.sourceAccountId ||
    original.destinationAccountNumber !== payload.destinationAccountNumber ||
    original.amountCents !== payload.amountCents ||
    original.description !== payload.description) {
    throw new HttpsError(
      "failed-precondition", "Request ID was used for another operation.",
      {reason: "REQUEST_ID_CONFLICT"},
    );
  }
  return parsed.data.result;
}

/** Coordinates transfer business rules without direct Firestore access. */
export class TransferService {
  /**
   * @param {TransferRepository} repository Transfer persistence.
   * @param {Auth} auth Admin Authentication lookup.
   * @param {NotificationService} notifications Primary-device push delivery.
   */
  constructor(
    private readonly repository: TransferRepository,
    private readonly auth: Pick<Auth, "getUser">,
    private readonly notifications:
      Pick<NotificationService, "sendToPrimaryDevice">,
  ) {}

  /**
   * Transfers simulated GTQ funds exactly once per normalized client request.
   * @param {string} uid Authenticated source owner.
   * @param {CreateTransferInput} input Validated callable input.
   * @return {Promise} Stable completed result.
   */
  async createTransfer(
    uid: string,
    input: CreateTransferInput,
  ): Promise<CreateTransferResult> {
    const amountCents = toCents(input.amount);
    if (amountCents === null || amountCents <= 0) {
      throw new HttpsError("invalid-argument", "Invalid request data.");
    }
    const payload: TransferPayload = {
      sourceAccountId: input.sourceAccountId,
      destinationAccountNumber: input.destinationAccountNumber,
      amountCents,
      description: input.description,
    };
    const existing = await this.repository.findRequest(uid, input.requestId);
    if (existing !== null) {
      return replay(existing, payload);
    }

    let verifiedDestination: AccountMatch & {ownerUid: string};
    try {
      verifiedDestination = uniqueDestination(
        await this.repository.findDestination(input.destinationAccountNumber),
      );
      if (verifiedDestination.ownerUid !== uid) {
        await this.verifyOwner(verifiedDestination.ownerUid);
      }
    } catch (error: unknown) {
      // Another invocation may have committed while preflight was in flight.
      const completed = await this.repository.findRequest(uid, input.requestId);
      if (completed !== null) {
        return replay(completed, payload);
      }
      throw error;
    }

    const result: CreateTransferResult = {
      success: true,
      transferId: randomUUID(),
      amount: input.amount,
      currency: "GTQ",
      status: "completed",
    };
    const outcome = await this.repository.runTransaction<TransferOutcome>(
      uid, input, (state) => {
        if (state.request !== null) {
          return {kind: "replay", result: replay(state.request, payload)};
        }
        const destination = uniqueDestination(state.destinations);
        if (destination.path !== verifiedDestination.path ||
        destination.ownerUid !== verifiedDestination.ownerUid) {
          throw new HttpsError(
            "failed-precondition", "Account data is inconsistent.",
          );
        }
        const sourcePath = `users/${uid}/accounts/${input.sourceAccountId}`;
        if (destination.path === sourcePath) {
          throw new HttpsError(
            "failed-precondition", "Source and destination must differ.",
            {reason: "SAME_ACCOUNT"},
          );
        }
        const sourceCents = accountBalance(state.source);
        const destinationCents = accountBalance(destination.data);
        if (destination.ownerUid !== uid) {
          const beneficiary = beneficiaryDocumentSchema.safeParse(
            state.beneficiary,
          );
          if (!beneficiary.success ||
          beneficiary.data.accountNumber !== input.destinationAccountNumber ||
          beneficiary.data.accountNumberMasked !==
            `****${input.destinationAccountNumber.slice(-4)}`) {
            throw new HttpsError(
              "failed-precondition", "A valid beneficiary is required.",
              {reason: "BENEFICIARY_REQUIRED"},
            );
          }
        }
        if (sourceCents < amountCents) {
          throw new HttpsError(
            "failed-precondition", "Insufficient funds.",
            {reason: "INSUFFICIENT_FUNDS"},
          );
        }
        const sourceBalance = fromCents(sourceCents - amountCents);
        const destinationBalance = fromCents(destinationCents + amountCents);
        if (sourceBalance === null || destinationBalance === null) {
          throw new HttpsError("failed-precondition", "Invalid monetary data.");
        }
        state.complete({
          destination, sourceBalance, destinationBalance, payload, result,
        });
        return {
          kind: "created",
          result,
          notification: destination.ownerUid === uid ? null : {
            recipientUid: destination.ownerUid,
            amountCents,
            lastFour: input.destinationAccountNumber.slice(-4),
          },
        };
      });
    if (outcome.kind === "created" && outcome.notification) {
      await this.notifyRecipient(outcome.notification);
    }
    return outcome.result;
  }

  /**
   * Awaits best-effort delivery without changing a committed transfer result.
   * @param {TransferNotification} notification Confirmed transaction metadata.
   */
  private async notifyRecipient(
    notification: TransferNotification,
  ): Promise<void> {
    try {
      const {recipientUid, amountCents, lastFour} = notification;
      const whole = Math.floor(amountCents / 100);
      const fraction = String(amountCents % 100).padStart(2, "0");
      await this.notifications.sendToPrimaryDevice(recipientUid, {
        title: "Transferencia recibida",
        body: `Has recibido Q${whole}.${fraction} en tu cuenta ` +
          `terminada en ${lastFour}.`,
      });
    } catch {
      logger.error("Transfer notification delivery failed.");
    }
  }

  /**
   * Distinguishes an unavailable owner from operational Admin Auth failures.
   * @param {string} uid Destination owner to verify outside Firestore.
   */
  private async verifyOwner(uid: string): Promise<void> {
    let disabled: boolean;
    try {
      disabled = (await this.auth.getUser(uid)).disabled;
    } catch (error: unknown) {
      if (typeof error === "object" && error !== null &&
        "code" in error && error.code === "auth/user-not-found") {
        throw new HttpsError("not-found", UNAVAILABLE);
      }
      throw error;
    }
    if (disabled) {
      throw new HttpsError("not-found", UNAVAILABLE);
    }
  }
}
