import {Content, FunctionCallingConfigMode} from "@google/genai";
import {logger} from "firebase-functions";
import {HttpsError} from "firebase-functions/v2/https";
import {assistantPrompt} from "../assistant-prompt";
import {RequestDeadline} from "../request-deadline";
import {getAccountsArgsSchema} from "../schemas/account-schemas";
import {
  assistantMessageSchema,
  assistantResponseSchema,
} from "../schemas/assistant-schemas";
import {executeGetAccounts} from "../tools/get-accounts";
import {
  AssistantClient,
  AccountsReader,
  AssistantRequest,
  AssistantResponse,
} from "../types/assistant-types";

/** Request-local manual function calling with verified read-only components. */
export class AssistantService {
  /**
   * @param {AssistantClient} client Stateless injectable generation client.
   * @param {AccountsReader} accounts Authenticated-owner account reader.
   */
  constructor(
    private readonly client: AssistantClient,
    private readonly accounts: AccountsReader,
  ) {}

  /**
   * Builds a new context for each validated request.
   * @param {string} uid UID supplied exclusively by the authenticated callable.
   * @param {AssistantRequest} input Validated and normalized request.
   * @return {Promise<AssistantResponse>} Exact public response.
   */
  async reply(
    uid: string, input: AssistantRequest,
  ): Promise<AssistantResponse> {
    const deadline = new RequestDeadline();
    try {
      return await this.converse(uid, input, deadline);
    } finally {
      deadline.dispose();
    }
  }

  /**
   * Executes at most two generations and one strictly validated tool.
   * @param {string} uid Authenticated UID.
   * @param {AssistantRequest} input Validated public request.
   * @param {RequestDeadline} deadline Shared logical operation budget.
   * @return {Promise<AssistantResponse>} Validated response.
   */
  private async converse(
    uid: string, input: AssistantRequest, deadline: RequestDeadline,
  ): Promise<AssistantResponse> {
    const contents: Content[] = input.history.map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [{text: message.text}],
    }));
    contents.push({role: "user", parts: [{text: input.message}]});

    const prompt = assistantPrompt(input.locale);
    const generate = (mode: FunctionCallingConfigMode.AUTO |
      FunctionCallingConfigMode.NONE) => deadline.wait(
      () => this.client.generate(prompt, contents, {
        mode, signal: deadline.signal, timeoutMs: deadline.remainingMs(),
      }),
    );
    let generation = await generate(FunctionCallingConfigMode.AUTO);
    const components: AssistantResponse["components"] = [];
    let emptyAccounts = false;
    if (generation.functionCalls.length) {
      if (generation.functionCalls.length !== 1) {
        throw new HttpsError("internal", "Assistant tool request is invalid.");
      }
      const call = generation.functionCalls[0];
      const args = getAccountsArgsSchema.safeParse(call.args);
      if (call.name !== "getAccounts" || !args.success) {
        throw new HttpsError("internal", "Assistant tool request is invalid.");
      }
      const result = await executeGetAccounts(
        uid, args.data, this.accounts, deadline,
      );
      emptyAccounts = result.accounts.length === 0;
      components.push(args.data.presentation === "balance_summary" ? {
        type: "balance_summary",
        data: {accounts: result.accounts, totals: result.totals},
      } : {
        type: "account_list", data: {accounts: result.accounts},
      });
      // Reuse the original model turn; signatures are bound to its exact parts.
      contents.push(generation.content, {
        role: "user",
        parts: [{
          functionResponse: {
            name: "getAccounts",
            ...(call.id !== undefined ? {id: call.id} : {}),
            response: {output: structuredClone({
              accounts: result.accounts,
              totals: result.totals,
              filters: result.filters,
            })},
          },
        }],
      });
      generation = await generate(FunctionCallingConfigMode.NONE);
      if (generation.functionCalls.length) {
        throw new HttpsError("internal", "Assistant tool request is invalid.");
      }
    }
    const text = assistantMessageSchema.safeParse(generation.message);
    if (!text.success) {
      throw new HttpsError("internal", "Assistant response is unavailable.");
    }
    const message = emptyAccounts ? (input.locale === "es" ?
      "No se encontraron cuentas activas que coincidan con la consulta." :
      "No active accounts matched the query.") : text.data;
    const result = assistantResponseSchema.safeParse({
      success: true, message, components,
    });
    if (!result.success) {
      logger.error("Financial assistant response invalid.", {code: "internal"});
      throw new HttpsError("internal", "Assistant response is unavailable.");
    }
    deadline.remainingMs();
    return result.data;
  }
}
