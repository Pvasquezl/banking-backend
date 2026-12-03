import {Content, FunctionCall, FunctionCallingConfigMode} from "@google/genai";
import {z} from "zod";
import {
  accountProjectionSchema,
  accountTotalSchema,
  getAccountsArgsSchema,
} from "../schemas/account-schemas";
import {
  assistantRequestSchema,
  assistantResponseSchema,
} from "../schemas/assistant-schemas";

export type AssistantRequest = z.infer<typeof assistantRequestSchema>;
export type AssistantResponse = z.infer<typeof assistantResponseSchema>;
export type GetAccountsArgs = z.infer<typeof getAccountsArgsSchema>;
export type AccountFilters = Pick<GetAccountsArgs, "accountType" | "currency">;
export type AccountProjection = z.infer<typeof accountProjectionSchema>;
export type AccountTotal = z.infer<typeof accountTotalSchema>;

export interface AccountsReader {
  listActive(
    uid: string, filters: AccountFilters, signal: AbortSignal,
  ): Promise<unknown[]>;
}

export interface AccountsResult {
  accounts: AccountProjection[];
  totals: AccountTotal[];
  filters: AccountFilters;
}

export interface GenerationOptions {
  signal: AbortSignal;
  timeoutMs: number;
  mode: FunctionCallingConfigMode.AUTO | FunctionCallingConfigMode.NONE;
}

export interface AssistantGeneration {
  content: Content;
  functionCalls: FunctionCall[];
  message?: string;
}

export interface AssistantClient {
  generate(
    systemInstruction: string, contents: Content[], options: GenerationOptions,
  ): Promise<AssistantGeneration>;
}
