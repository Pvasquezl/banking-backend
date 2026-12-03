import {FunctionDeclaration} from "@google/genai";
import {HttpsError} from "firebase-functions/v2/https";
import {fromCents, toCents} from "../../transfers/money";
import {RequestDeadline} from "../request-deadline";
import {storedAccountSchema} from "../schemas/account-schemas";
import {
  AccountProjection,
  AccountsReader,
  AccountsResult,
  GetAccountsArgs,
} from "../types/assistant-types";

export const getAccountsDeclaration: FunctionDeclaration = {
  name: "getAccounts",
  description: "Read the authenticated user's active accounts and balances. " +
    "Use balance_summary for balances, totals and financial summaries; " +
    "use account_list to list or identify accounts. Optional accountType " +
    "and currency filters restrict the scope; presentation does not filter.",
  parametersJsonSchema: {
    type: "object",
    properties: {
      accountType: {type: "string", enum: ["monetary", "savings", "card"]},
      currency: {type: "string", enum: ["GTQ", "USD"]},
      presentation: {
        type: "string", enum: ["balance_summary", "account_list"],
      },
    },
    required: ["presentation"],
    additionalProperties: false,
  },
};

/** @return {HttpsError} Sanitized invalid persisted financial data error. */
function invalidAccounts(): HttpsError {
  return new HttpsError("internal", "Assistant account data is unavailable.");
}

/**
 * Produces only approved fields, regardless of extra persisted properties.
 * @param {unknown} record Selected account data.
 * @return {AccountProjection} Validated public projection.
 */
function projectAccount(record: unknown): AccountProjection {
  const parsed = storedAccountSchema.safeParse(record);
  if (!parsed.success) throw invalidAccounts();
  const account = parsed.data;
  return {
    name: account.name,
    accountType: account.accountType,
    accountNumberMasked: account.accountNumberMasked,
    currency: account.currency,
    balance: account.balance,
    isPrimary: account.isPrimary,
  };
}

/**
 * Uses ordinal ordering independent of the request's locale.
 * @param {AccountProjection} a First account.
 * @param {AccountProjection} b Second account.
 * @return {number} Stable comparison.
 */
function compareAccounts(a: AccountProjection, b: AccountProjection): number {
  const first = [a.currency, String(!a.isPrimary), a.name,
    a.accountNumberMasked, a.accountType];
  const second = [b.currency, String(!b.isPrimary), b.name,
    b.accountNumberMasked, b.accountType];
  for (let index = 0; index < first.length; index++) {
    if (first[index] < second[index]) return -1;
    if (first[index] > second[index]) return 1;
  }
  return a.balance - b.balance;
}

/**
 * Reads once and computes complete totals for exactly the requested scope.
 * @param {string} uid Authenticated owner.
 * @param {GetAccountsArgs} args Strictly validated model arguments.
 * @param {AccountsReader} reader Injectable owner-scoped reader.
 * @param {RequestDeadline} deadline Shared operation budget.
 * @return {Promise<AccountsResult>} Verified data with applied filters.
 */
export async function executeGetAccounts(
  uid: string, args: GetAccountsArgs, reader: AccountsReader,
  deadline: RequestDeadline,
): Promise<AccountsResult> {
  const filters = {
    ...(args.accountType ? {accountType: args.accountType} : {}),
    ...(args.currency ? {currency: args.currency} : {}),
  };
  const records = await deadline.wait(
    () => reader.listActive(uid, filters, deadline.signal),
  );
  if (records.length > 50) {
    throw new HttpsError(
      "resource-exhausted", "Assistant account limit exceeded.",
    );
  }
  const accounts = records.map(projectAccount).sort(compareAccounts);
  const centsByCurrency = new Map<AccountProjection["currency"], number>();
  for (const account of accounts) {
    const cents = toCents(account.balance);
    if (cents === null) throw invalidAccounts();
    const total = (centsByCurrency.get(account.currency) ?? 0) + cents;
    if (!Number.isSafeInteger(total)) throw invalidAccounts();
    centsByCurrency.set(account.currency, total);
  }
  const totals = [...centsByCurrency.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  ).map(([currency, cents]) => {
    const totalBalance = fromCents(cents);
    if (totalBalance === null) throw invalidAccounts();
    return {currency, totalBalance};
  });
  deadline.remainingMs();
  return {accounts, totals, filters};
}
