import {Timestamp} from "firebase-admin/firestore";
import {z} from "zod";

const accountNumberSchema = z.string().regex(/^[0-9]{10}$/);
const accountTypeSchema = z.enum(["monetary", "savings", "card"]);

export const addBeneficiarySchema = z.object({
  accountNumber: z.string().trim().regex(/^[0-9]{10}$/),
}).strict();

/** Firestore fields required for an eligible destination account. */
export const beneficiaryAccountSchema = z.object({
  accountNumber: accountNumberSchema,
  accountNumberMasked: z.string().regex(/^\*{4}[0-9]{4}$/),
  accountType: accountTypeSchema,
  status: z.literal("active"),
  currency: z.literal("GTQ"),
});

/** Public profile fields used to form the account holder's name. */
export const beneficiaryProfileSchema = z.object({
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
});

/** Exact persisted fields accepted for an existing beneficiary record. */
export const beneficiaryDocumentSchema = z.object({
  accountNumber: accountNumberSchema,
  accountNumberMasked: z.string().regex(/^\*{4}[0-9]{4}$/),
  holderName: z.string().trim().min(1),
  accountType: accountTypeSchema,
  currency: z.literal("GTQ"),
  createdAt: z.instanceof(Timestamp),
}).strict();
