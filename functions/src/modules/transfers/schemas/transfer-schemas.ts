import {Timestamp} from "firebase-admin/firestore";
import {z} from "zod";
import {toCents} from "../money";

const sourceAccountIdSchema = z.string().min(1)
  .refine((value) => !/[\\/]/.test(value) &&
    value !== "." && value !== ".." && !/^__.*__$/.test(value) &&
    Buffer.byteLength(value, "utf8") <= 1500);
const amountSchema = z.number().positive().refine((value) =>
  toCents(value) !== null);

export const createTransferSchema = z.object({
  sourceAccountId: sourceAccountIdSchema,
  destinationAccountNumber: z.string().trim().regex(/^[0-9]{10}$/),
  amount: amountSchema,
  description: z.string().trim().min(1).max(150),
  requestId: z.uuid(),
}).strict();

export const transferAccountSchema = z.object({
  status: z.literal("active"),
  currency: z.literal("GTQ"),
  accountType: z.enum(["monetary", "savings", "card"]),
  balance: z.unknown(),
});

export const transferPayloadSchema = z.object({
  sourceAccountId: sourceAccountIdSchema,
  destinationAccountNumber: z.string().regex(/^[0-9]{10}$/),
  amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  description: z.string().min(1).max(150),
}).strict();

export const transferResultSchema = z.object({
  success: z.literal(true),
  transferId: z.uuid(),
  amount: amountSchema,
  currency: z.literal("GTQ"),
  status: z.literal("completed"),
}).strict();

export const transferRequestSchema = z.object({
  payload: transferPayloadSchema,
  result: transferResultSchema,
  createdAt: z.instanceof(Timestamp),
}).strict();
