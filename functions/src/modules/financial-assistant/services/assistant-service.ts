import {Content} from "@google/genai";
import {logger} from "firebase-functions";
import {HttpsError} from "firebase-functions/v2/https";
import {assistantPrompt} from "../assistant-prompt";
import {assistantResponseSchema} from "../schemas/assistant-schemas";
import {
  AssistantClient,
  AssistantRequest,
  AssistantResponse,
} from "../types/assistant-types";

/** Builds stateless educational conversations without banking access. */
export class AssistantService {
  /** @param {AssistantClient} client Injectable text generation client. */
  constructor(private readonly client: AssistantClient) {}

  /**
   * Builds a new context for each validated request.
   * @param {AssistantRequest} input Validated and normalized request.
   * @return {Promise<AssistantResponse>} Exact public response.
   */
  async reply(input: AssistantRequest): Promise<AssistantResponse> {
    const contents: Content[] = input.history.map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [{text: message.text}],
    }));
    contents.push({role: "user", parts: [{text: input.message}]});

    const message = await this.client.generate(
      assistantPrompt(input.locale), contents,
    );
    const result = assistantResponseSchema.safeParse({
      success: true, message, components: [],
    });
    if (!result.success) {
      logger.error("Financial assistant response invalid.", {code: "internal"});
      throw new HttpsError("internal", "Assistant response is unavailable.");
    }
    return result.data;
  }
}
