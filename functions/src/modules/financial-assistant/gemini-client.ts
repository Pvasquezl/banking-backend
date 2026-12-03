import {
  ApiError,
  Content,
  GoogleGenAI,
  Models,
  ThinkingLevel,
} from "@google/genai";
import {logger} from "firebase-functions";
import {HttpsError} from "firebase-functions/v2/https";
import {z} from "zod";
import {assistantMessageSchema} from "./schemas/assistant-schemas";
import {getAccountsDeclaration} from "./tools/get-accounts";
import {
  AssistantClient,
  AssistantGeneration,
  GenerationOptions,
} from "./types/assistant-types";

const NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
  "UND_ERR_SOCKET",
]);
const TIMEOUT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT",
]);
const ERROR_MESSAGES = {
  "resource-exhausted": "Assistant quota exceeded. Try again later.",
  "unavailable": "Assistant temporarily unavailable.",
  "deadline-exceeded": "Assistant request timed out.",
  "internal": "Assistant response is unavailable.",
} as const;
type AssistantErrorCode = keyof typeof ERROR_MESSAGES;

const safetyRatingsSchema = z.array(z.object({
  blocked: z.boolean().optional(),
})).refine((ratings) => !ratings.some((rating) => rating.blocked));

const providerResponseSchema = z.object({
  promptFeedback: z.object({
    blockReason: z.string().optional(),
    safetyRatings: safetyRatingsSchema.optional(),
  }).optional(),
  candidates: z.array(z.object({
    finishReason: z.literal("STOP"),
    safetyRatings: safetyRatingsSchema.optional(),
    content: z.object({
      role: z.literal("model").optional(),
      parts: z.array(z.object({
        text: z.string().optional(),
        thought: z.boolean().optional(),
        thoughtSignature: z.string().optional(),
        partMetadata: z.unknown().optional(),
        functionCall: z.object({
          name: z.string().optional(),
          id: z.string().optional(),
          args: z.record(z.string(), z.unknown()).optional(),
        }).strict().optional(),
      }).strict()).min(1),
    }),
  })).length(1),
});

/**
 * Maps only known provider and transport failures to safe public categories.
 * @param {unknown} error Original error, never logged or returned.
 * @param {boolean} timedOut Whether this request reached its deadline.
 * @return {AssistantErrorCode} Sanitized failure category.
 */
function errorCode(error: unknown, timedOut: boolean): AssistantErrorCode {
  if (timedOut || (error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError"))) {
    return "deadline-exceeded";
  }
  if (error instanceof ApiError) {
    if (error.status === 429) return "resource-exhausted";
    if (error.status === 408 || error.status === 504) {
      return "deadline-exceeded";
    }
    if (error.status >= 500 && error.status <= 599) return "unavailable";
    return "internal";
  }
  const cause = typeof error === "object" && error !== null &&
    "cause" in error ? error.cause : error;
  const code = typeof cause === "object" && cause !== null &&
    "code" in cause ? cause.code : undefined;
  if (typeof code === "string" && TIMEOUT_CODES.has(code)) {
    return "deadline-exceeded";
  }
  if ((typeof code === "string" && NETWORK_CODES.has(code)) ||
    (error instanceof TypeError && error.message === "fetch failed")) {
    return "unavailable";
  }
  return "internal";
}

/**
 * Extracts visible text only after the complete provider response is checked.
 * @param {Content} content Original validated candidate content.
 * @return {string} Validated visible text, without thoughts or signatures.
 */
function responseText(content: Content): string {
  const text = (content.parts ?? [])
    .filter((part) => !part.thought)
    .map((part) => part.text ?? "")
    .join("");
  const message = assistantMessageSchema.safeParse(text);
  if (!message.success) throw new Error("Invalid assistant response.");
  return message.data;
}

/** Stateless SDK adapter with request-owned orchestration and cancellation. */
export class GeminiClient implements AssistantClient {
  /**
   * @param {object} models Injectable SDK operation.
   * @param {string} model Backend-owned model identifier.
   */
  constructor(
    private readonly models: Pick<Models, "generateContent">,
    private readonly model: string,
  ) {}

  /**
   * Keeps cancellation active until the entire SDK response has been read.
   * @param {string} systemInstruction Server-owned prompt.
   * @param {Content[]} contents Request-local conversation.
   * @param {GenerationOptions} options Request-owned cancellation and mode.
   * @return {Promise<AssistantGeneration>} Original turn and validated output.
   */
  async generate(
    systemInstruction: string,
    contents: Content[],
    options: GenerationOptions,
  ): Promise<AssistantGeneration> {
    try {
      options.signal.throwIfAborted();
      const response = await this.models.generateContent({
        model: this.model,
        contents,
        config: {
          systemInstruction,
          candidateCount: 1,
          maxOutputTokens: 1024,
          responseMimeType: "text/plain",
          thinkingConfig: {
            thinkingLevel: ThinkingLevel.LOW,
            includeThoughts: false,
          },
          automaticContinuation: false,
          automaticFunctionCalling: {disable: true},
          tools: [{functionDeclarations: [getAccountsDeclaration]}],
          toolConfig: {functionCallingConfig: {mode: options.mode}},
          store: false,
          httpOptions: {
            timeout: options.timeoutMs,
            retryOptions: {attempts: 1},
          },
          abortSignal: options.signal,
        },
      });
      options.signal.throwIfAborted();
      const parsed = providerResponseSchema.safeParse(response);
      const content = response.candidates?.[0].content;
      if (!parsed.success || parsed.data.promptFeedback?.blockReason ||
        !content?.parts) {
        throw new Error("Invalid assistant response.");
      }
      const functionCalls = content.parts.flatMap((part) =>
        part.functionCall ? [part.functionCall] : [],
      );
      if (functionCalls.length && content.role !== "model") {
        throw new Error("Invalid assistant response.");
      }
      return {
        content,
        functionCalls,
        message: functionCalls.length ? undefined : responseText(content),
      };
    } catch (error: unknown) {
      const code = errorCode(error, options.signal.aborted);
      logger.error("Financial assistant generation failed.", {code});
      throw new HttpsError(code, ERROR_MESSAGES[code]);
    }
  }
}

/**
 * Creates a stateless Developer API client only after request validation.
 * @param {string} apiKey Secret Manager value.
 * @param {string} model Backend parameter, never client input.
 * @return {GeminiClient} Configured generation adapter.
 */
export function createGeminiClient(
  apiKey: string,
  model: string,
): GeminiClient {
  const validModel = /^gemini-[a-z0-9.-]*flash[a-z0-9.-]*$/.test(model);
  if (!apiKey.trim() || !validModel) {
    throw new Error("Invalid assistant configuration.");
  }
  const sdk = new GoogleGenAI({
    apiKey,
    enterprise: false,
    apiVersion: "v1",
    httpOptions: {baseUrl: "https://generativelanguage.googleapis.com"},
  });
  return new GeminiClient(sdk.models, model);
}
