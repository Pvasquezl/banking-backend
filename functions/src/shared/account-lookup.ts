import {
  Firestore,
  Query,
  QueryDocumentSnapshot,
} from "firebase-admin/firestore";

export interface AccountMatch {
  path: string;
  ownerUid: string | null;
  accountId: string;
  data: unknown;
}

/**
 * Builds the bounded lookup without filtering out duplicate account numbers.
 * @param {Firestore} db Firestore instance.
 * @param {string} accountNumber Exact account number.
 * @return {Query} Account-number collection-group query.
 */
export function accountNumberQuery(
  db: Firestore,
  accountNumber: string,
): Query {
  return db.collectionGroup("accounts")
    .where("accountNumber", "==", accountNumber)
    .limit(2);
}

/**
 * Accepts ownership only for the exact users/{uid}/accounts/{id} path.
 * @param {QueryDocumentSnapshot} document Matching account document.
 * @return {AccountMatch} Account data and validated path information.
 */
export function readAccountMatch(
  document: QueryDocumentSnapshot,
): AccountMatch {
  const path = document.ref.path;
  const segments = path.split("/");
  const valid = segments.length === 4 &&
    segments[0] === "users" && segments[2] === "accounts" &&
    Boolean(segments[1]) && Boolean(segments[3]);
  return {
    path,
    ownerUid: valid ? segments[1] : null,
    accountId: document.id,
    data: document.data(),
  };
}
