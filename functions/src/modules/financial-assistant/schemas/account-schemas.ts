import {z} from "zod";
import {toCents} from "../../transfers/money";

export const currencySchema = z.enum(["GTQ", "USD"]);
export const accountTypeSchema = z.enum(["monetary", "savings", "card"]);
export const presentationSchema = z.enum(["balance_summary", "account_list"]);
const balanceSchema = z.number().refine((value) => toCents(value) !== null);

export const getAccountsArgsSchema = z.object({
  accountType: accountTypeSchema.optional(),
  currency: currencySchema.optional(),
  presentation: presentationSchema,
}).strict();

export const accountProjectionSchema = z.object({
  name: z.string().trim().min(1).max(100),
  accountType: accountTypeSchema,
  accountNumberMasked: z.string().length(8).regex(/^\*{4}[0-9]{4}$/),
  currency: currencySchema,
  balance: balanceSchema,
  isPrimary: z.boolean(),
}).strict();

export const storedAccountSchema = accountProjectionSchema.extend({
  status: z.literal("active"),
}).strip();

export const accountTotalSchema = z.object({
  currency: currencySchema,
  totalBalance: balanceSchema,
}).strict();

export const financialComponentSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("balance_summary"),
    data: z.object({
      totals: z.array(accountTotalSchema).max(2),
      accounts: z.array(accountProjectionSchema).max(50),
    }).strict(),
  }).strict(),
  z.object({
    type: z.literal("account_list"),
    data: z.object({
      accounts: z.array(accountProjectionSchema).max(50),
    }).strict(),
  }).strict(),
]);
