import {randomUUID} from "node:crypto";
import {FieldValue, Firestore} from "firebase-admin/firestore";
import {
  accountNumberQuery,
  readAccountMatch,
} from "../../../shared/account-lookup";
import {
  CreateTransferInput,
  TransferTransactionState,
} from "../types/transfer-types";

/** Owns all transfer reads and the single atomic Firestore commit. */
export class TransferRepository {
  /** @param {Firestore} db Firestore instance. */
  constructor(private readonly db: Firestore) {}

  /**
   * Checks replay before any mutable account or Auth validations.
   * @param {string} uid Authenticated user.
   * @param {string} requestId Client operation key.
   * @return {Promise} Existing idempotency document, if any.
   */
  async findRequest(uid: string, requestId: string): Promise<unknown | null> {
    const document = await this.db.doc(
      `users/${uid}/transferRequests/${requestId}`,
    ).get();
    return document.exists ? document.data() : null;
  }

  /**
   * Resolves the destination for pre-transaction Auth verification.
   * @param {string} accountNumber Exact account number.
   * @return {Promise} Bounded account matches.
   */
  async findDestination(accountNumber: string) {
    const snapshot = await accountNumberQuery(this.db, accountNumber).get();
    return snapshot.docs.map(readAccountMatch);
  }

  /**
   * Revalidates reads and commits balances, history and replay result together.
   * @param {string} uid Authenticated user.
   * @param {CreateTransferInput} input Validated request.
   * @param {Function} operation Business validation using transaction state.
   * @return {Promise} Committed result.
   */
  async runTransaction<Result>(
    uid: string,
    input: CreateTransferInput,
    operation: (state: TransferTransactionState) => Result,
  ): Promise<Result> {
    const requestRef = this.db.doc(
      `users/${uid}/transferRequests/${input.requestId}`,
    );
    const sourceRef = this.db.doc(
      `users/${uid}/accounts/${input.sourceAccountId}`,
    );
    const outgoingId = randomUUID();
    const incomingId = randomUUID();

    return this.db.runTransaction(async (transaction) => {
      const requestDoc = await transaction.get(requestRef);
      let source: unknown | null = null;
      let destinations: TransferTransactionState["destinations"] = [];
      let beneficiary: unknown | null = null;
      if (!requestDoc.exists) {
        const sourceDoc = await transaction.get(sourceRef);
        source = sourceDoc.exists ? sourceDoc.data() : null;
        const destinationSnapshot = await transaction.get(
          accountNumberQuery(this.db, input.destinationAccountNumber),
        );
        destinations = destinationSnapshot.docs.map(readAccountMatch);
        if (destinations.length === 1 && destinations[0].ownerUid !== uid) {
          const beneficiaryDoc = await transaction.get(this.db.doc(
            `users/${uid}/beneficiaries/${input.destinationAccountNumber}`,
          ));
          beneficiary = beneficiaryDoc.exists ? beneficiaryDoc.data() : null;
        }
      }

      return operation({
        request: requestDoc.exists ? requestDoc.data() : null,
        source,
        destinations,
        beneficiary,
        complete: (write) => {
          const now = FieldValue.serverTimestamp();
          const internal = write.destination.ownerUid === uid;
          transaction.update(sourceRef, {
            balance: write.sourceBalance, updatedAt: now,
          });
          transaction.update(this.db.doc(write.destination.path), {
            balance: write.destinationBalance, updatedAt: now,
          });
          const movement = {
            type: "transfer",
            status: "completed",
            amount: write.result.amount,
            currency: "GTQ",
            description: write.payload.description,
            transferId: write.result.transferId,
            createdAt: now,
            updatedAt: now,
          };
          transaction.create(
            this.db.doc(`users/${uid}/transactions/${outgoingId}`),
            {
              ...movement,
              direction: internal ? "internal" : "outgoing",
              fromAccountId: input.sourceAccountId,
              ...(internal ? {toAccountId: write.destination.accountId} : {}),
            },
          );
          if (!internal) {
            transaction.create(this.db.doc(
              `users/${write.destination.ownerUid}/transactions/${incomingId}`,
            ), {
              ...movement,
              direction: "incoming",
              toAccountId: write.destination.accountId,
            });
          }
          transaction.create(requestRef, {
            payload: write.payload, result: write.result, createdAt: now,
          });
        },
      });
    });
  }
}
