import {Auth} from "firebase-admin/auth";
import {HttpsError} from "firebase-functions/v2/https";
import {
  beneficiaryAccountSchema,
  beneficiaryDocumentSchema,
  beneficiaryProfileSchema,
} from "../schemas/beneficiary-schemas";
import {BeneficiaryRepository} from "../repositories/beneficiary-repository";
import {
  AccountRecord,
  AddBeneficiaryInput,
  AddBeneficiaryResult,
  BeneficiaryAccount,
  BeneficiaryDetails,
  BeneficiaryTransactionState,
} from "../types/beneficiary-types";

type AccountWithOwner = AccountRecord & {ownerUid: string};

const ACCOUNT_UNAVAILABLE = "Account is unavailable.";
const INCONSISTENT_ACCOUNT = "Account data is inconsistent.";
const INCONSISTENT_BENEFICIARY = "Beneficiary data is inconsistent.";

/**
 * Creates a sanitized callable error for beneficiary business rules.
 * @param {"not-found" | "failed-precondition"} code Public error code.
 * @param {string} message Safe client-facing message.
 * @return {HttpsError} Callable error.
 */
function accountError(
  code: "not-found" | "failed-precondition",
  message: string,
): HttpsError {
  return new HttpsError(code, message);
}

/**
 * Requires exactly one account at the expected Firestore path.
 * @param {AccountRecord[]} accounts Collection-group matches.
 * @return {AccountWithOwner} The unique account.
 */
function getSingleAccount(
  accounts: AccountRecord[],
): AccountWithOwner {
  if (accounts.length === 0) {
    throw accountError("not-found", ACCOUNT_UNAVAILABLE);
  }
  if (accounts.length !== 1) {
    throw accountError("failed-precondition", INCONSISTENT_ACCOUNT);
  }
  const account = accounts[0];
  if (!account || !account.ownerUid) {
    throw accountError("failed-precondition", INCONSISTENT_ACCOUNT);
  }
  return {ownerUid: account.ownerUid, data: account.data};
}

/**
 * Validates account fields without exposing why an account is ineligible.
 * @param {AccountRecord} account Candidate account.
 * @param {string} accountNumber Requested account number.
 * @return {BeneficiaryAccount} Validated account fields.
 */
function parseEligibleAccount(
  account: AccountRecord,
  accountNumber: string,
): BeneficiaryAccount {
  const parsed = beneficiaryAccountSchema.safeParse(account.data);
  if (
    !parsed.success ||
    parsed.data.accountNumber !== accountNumber ||
    !parsed.data.accountNumberMasked.endsWith(accountNumber.slice(-4))
  ) {
    throw accountError("not-found", ACCOUNT_UNAVAILABLE);
  }
  return parsed.data;
}

/**
 * Builds the public beneficiary fields from transaction-scoped profile data.
 * @param {BeneficiaryTransactionState} state Read transaction state.
 * @param {BeneficiaryAccount} account Validated account.
 * @return {BeneficiaryDetails} Safe fields for response and persistence.
 */
function getBeneficiaryDetails(
  state: BeneficiaryTransactionState,
  account: BeneficiaryAccount,
): BeneficiaryDetails {
  const profile = beneficiaryProfileSchema.safeParse(state.profile);
  if (!profile.success) {
    throw accountError("not-found", ACCOUNT_UNAVAILABLE);
  }

  return {
    accountNumber: account.accountNumber,
    accountNumberMasked: account.accountNumberMasked,
    holderName: `${profile.data.firstName} ${profile.data.lastName}`,
    accountType: account.accountType,
    currency: account.currency,
  };
}

/**
 * Identifies only the expected missing-user Admin Auth error.
 * @param {unknown} error Admin Auth failure.
 * @return {boolean} Whether the owner does not exist.
 */
function isAuthUserNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && error.code === "auth/user-not-found";
}

/**
 * Rejects existing beneficiary documents outside the persisted schema.
 * @param {unknown} value Stored Firestore value.
 * @param {string} accountNumber Expected deterministic document ID.
 * @return {BeneficiaryDetails} Validated existing details.
 */
function assertExistingBeneficiary(
  value: unknown,
  accountNumber: string,
): BeneficiaryDetails {
  const parsed = beneficiaryDocumentSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.accountNumber !== accountNumber ||
    !parsed.data.accountNumberMasked.endsWith(accountNumber.slice(-4))
  ) {
    throw accountError("failed-precondition", INCONSISTENT_BENEFICIARY);
  }

  return {
    accountNumber: parsed.data.accountNumber,
    accountNumberMasked: parsed.data.accountNumberMasked,
    holderName: parsed.data.holderName,
    accountType: parsed.data.accountType,
    currency: parsed.data.currency,
  };
}

/**
 * Compares only the descriptive fields allowed to change.
 * @param {BeneficiaryDetails} current Stored details.
 * @param {BeneficiaryDetails} next Current destination details.
 * @return {boolean} Whether no write is needed.
 */
function sameDetails(
  current: BeneficiaryDetails,
  next: BeneficiaryDetails,
): boolean {
  return current.accountNumber === next.accountNumber &&
    current.accountNumberMasked === next.accountNumberMasked &&
    current.holderName === next.holderName &&
    current.accountType === next.accountType &&
    current.currency === next.currency;
}

/** Applies beneficiary eligibility, ownership and idempotency rules. */
export class BeneficiaryService {
  /**
   * @param {BeneficiaryRepository} repository Firestore persistence.
   * @param {Pick<Auth, "getUser">} auth Firebase Admin Authentication.
   */
  constructor(
    private readonly repository: BeneficiaryRepository,
    private readonly auth: Pick<Auth, "getUser">,
  ) {}

  /**
   * Registers or refreshes an eligible beneficiary for the authenticated user.
   * @param {string} requesterUid Authenticated user.
   * @param {AddBeneficiaryInput} input Validated request.
   * @return {Promise} Public beneficiary result.
   */
  async addBeneficiary(
    requesterUid: string,
    input: AddBeneficiaryInput,
  ): Promise<AddBeneficiaryResult> {
    const account = getSingleAccount(
      await this.repository.findAccountsByNumber(input.accountNumber),
    );
    parseEligibleAccount(account, input.accountNumber);

    if (account.ownerUid === requesterUid) {
      throw accountError(
        "failed-precondition",
        "You cannot add your own account as a beneficiary.",
      );
    }

    let ownerDisabled: boolean;
    try {
      ownerDisabled = (await this.auth.getUser(account.ownerUid)).disabled;
    } catch (error: unknown) {
      if (isAuthUserNotFound(error)) {
        throw accountError("not-found", ACCOUNT_UNAVAILABLE);
      }
      throw error;
    }
    if (ownerDisabled) {
      throw accountError("not-found", ACCOUNT_UNAVAILABLE);
    }

    return this.repository.runTransaction(
      requesterUid,
      input.accountNumber,
      (state) => {
        const currentAccount = getSingleAccount(state.accounts);
        if (currentAccount.ownerUid !== account.ownerUid) {
          throw accountError("failed-precondition", INCONSISTENT_ACCOUNT);
        }
        const currentEligibleAccount = parseEligibleAccount(
          currentAccount,
          input.accountNumber,
        );
        if (currentAccount.ownerUid === requesterUid) {
          throw accountError(
            "failed-precondition",
            "You cannot add your own account as a beneficiary.",
          );
        }

        const details = getBeneficiaryDetails(state, currentEligibleAccount);
        if (state.beneficiary === null) {
          state.saveBeneficiary(details, true);
        } else {
          const existing = assertExistingBeneficiary(
            state.beneficiary,
            input.accountNumber,
          );
          if (!sameDetails(existing, details)) {
            state.saveBeneficiary(details, false);
          }
        }

        return {success: true, beneficiary: details};
      },
    );
  }
}
