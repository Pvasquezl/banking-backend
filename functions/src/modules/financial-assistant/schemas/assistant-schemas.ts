import {z} from "zod";
import {financialComponentSchema} from "./account-schemas";

export const assistantMessageSchema = z.string().trim().min(1).max(4000);

export const assistantRequestSchema = z.object({
  message: z.string().trim().min(1).max(1000),
  locale: z.enum(["es", "en"]),
  history: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    text: assistantMessageSchema,
  }).strict()).max(12),
}).strict().refine(
  (input) => input.message.length + input.history.reduce(
    (total, message) => total + message.text.length, 0,
  ) <= 12000,
  {message: "Conversation exceeds the character limit."},
);

export const assistantResponseSchema = z.object({
  success: z.literal(true),
  message: assistantMessageSchema,
  components: z.array(financialComponentSchema).max(1),
}).strict();
