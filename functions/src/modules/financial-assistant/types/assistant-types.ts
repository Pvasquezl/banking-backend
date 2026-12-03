import {Content} from "@google/genai";
import {z} from "zod";
import {
  assistantRequestSchema,
  assistantResponseSchema,
} from "../schemas/assistant-schemas";

export type AssistantRequest = z.infer<typeof assistantRequestSchema>;
export type AssistantResponse = z.infer<typeof assistantResponseSchema>;

export interface AssistantClient {
  generate(systemInstruction: string, contents: Content[]): Promise<string>;
}
