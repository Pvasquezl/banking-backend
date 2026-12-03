import {
  FieldValue,
  Firestore,
} from "firebase-admin/firestore";
import {
  accountNumberQuery,
  readAccountMatch,
} from "../../../shared/account-lookup";
import {
  AccountRecord,
  BeneficiaryTransactionState,
} from "../types/beneficiary-types";

/** Owns account lookups and beneficiary persistence in Firestore. */
export class BeneficiaryRepository {
  /** @param {Firestore} db Firestore instance. */
  constructor(private readonly db: Firestore) {}

  /**
   * Finds all matching accounts up to the duplicate-detection limit.
   * @param {string} accountNumber Exact account number.
   * @return {Promise} Matching account records.
   */
  async findAccountsByNumber(accountNumber: string): Promise<AccountRecord[]> {
    const snapshot = await accountNumberQuery(this.db, accountNumber).get();
    return snapshot.docs.map((document) => {
      const {ownerUid, data} = readAccountMatch(document);
      return {ownerUid, data};
    });
  }

  /**
   * Re-reads the account query and related documents before a write.
   * @param {string} uid Authenticated beneficiary owner.
   * @param {string} accountNumber Exact account number.
   * @param {Function} operation Validates state and schedules writes.
   * @return {Promise} Committed operation result.
   */
  async runTransaction<Result>(
    uid: string,
    accountNumber: string,
    operation: (state: BeneficiaryTransactionState) => Result,
  ): Promise<Result> {
    const beneficiaryRef = this.db.doc(
      `users/${uid}/beneficiaries/${accountNumber}`,
    );

    return this.db.runTransaction(async (transaction) => {
      const accountSnapshot = await transaction.get(
        accountNumberQuery(this.db, accountNumber),
      );
      const accounts = accountSnapshot.docs.map((document) => {
        const {ownerUid, data} = readAccountMatch(document);
        return {ownerUid, data};
      });
      const account = accounts.length === 1 ? accounts[0] : undefined;
      let profile: unknown | null = null;
      let beneficiary: unknown | null = null;

      if (account?.ownerUid) {
        const [profileDocument, beneficiaryDocument] =
          await transaction.getAll(
            this.db.doc(`users/${account.ownerUid}`),
            beneficiaryRef,
          );
        profile = profileDocument.exists ? profileDocument.data() : null;
        beneficiary = beneficiaryDocument.exists ?
          beneficiaryDocument.data() : null;
      }

      return operation({
        accounts,
        profile,
        beneficiary,
        saveBeneficiary: (details, create) => {
          if (create) {
            transaction.create(beneficiaryRef, {
              ...details,
              createdAt: FieldValue.serverTimestamp(),
            });
          } else {
            transaction.set(beneficiaryRef, {...details}, {merge: true});
          }
        },
      });
    });
  }
}
