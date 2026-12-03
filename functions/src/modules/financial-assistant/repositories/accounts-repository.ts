import {Firestore} from "firebase-admin/firestore";
import {HttpsError} from "firebase-functions/v2/https";
import {
  AccountFilters,
  AccountsReader,
} from "../types/assistant-types";

/** Bounded read of the authenticated owner's existing account collection. */
export class AccountsRepository implements AccountsReader {
  /** @param {Firestore} db Shared Firestore instance, unchanged globally. */
  constructor(private readonly db: Firestore) {}

  /**
   * Applies filters before the sentinel limit; presentation is not a filter.
   * @param {string} uid Authenticated UID, never supplied by the model.
   * @param {AccountFilters} filters Validated equality filters.
   * @param {AbortSignal} signal Logical cancellation, not RPC cancellation.
   * @return {Promise<unknown[]>} Selected fields only, pending validation.
   */
  async listActive(
    uid: string, filters: AccountFilters, signal: AbortSignal,
  ): Promise<unknown[]> {
    signal.throwIfAborted();
    if (!uid || uid.includes("/")) {
      throw new HttpsError(
        "internal", "Assistant account data is unavailable.",
      );
    }
    let query = this.db.collection("users").doc(uid).collection("accounts")
      .where("status", "==", "active");
    if (filters.accountType) {
      query = query.where("accountType", "==", filters.accountType);
    }
    if (filters.currency) {
      query = query.where("currency", "==", filters.currency);
    }
    const snapshot = await query.select(
      "status", "name", "accountType", "accountNumberMasked",
      "currency", "balance", "isPrimary",
    ).limit(51).get();
    signal.throwIfAborted();
    return snapshot.docs.map((document) => document.data());
  }
}
