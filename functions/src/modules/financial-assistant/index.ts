import {defineSecret, defineString} from "firebase-functions/params";
import {authenticatedCallable} from "../../shared/callable";
import {createGeminiClient} from "./gemini-client";
import {assistantRequestSchema} from "./schemas/assistant-schemas";
import {AssistantService} from "./services/assistant-service";

const geminiApiKey = defineSecret("GEMINI_API_KEY");
const geminiModel = defineString("GEMINI_MODEL", {
  default: "gemini-3.8-flash",
});
let assistantService: AssistantService | undefined;

export const financialAssistant = authenticatedCallable(
  assistantRequestSchema,
  async (_uid, input) => {
    assistantService ??= new AssistantService(
      createGeminiClient(geminiApiKey.value(), geminiModel.value()),
    );
    return assistantService.reply(input);
  },
  {region: "us-central1", timeoutSeconds: 30, secrets: [geminiApiKey]},
);
