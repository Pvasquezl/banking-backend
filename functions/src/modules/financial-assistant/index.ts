import {defineSecret, defineString} from "firebase-functions/params";
import {authenticatedCallable} from "../../shared/callable";
import {firestore} from "../../shared/firebase";
import {createGeminiClient} from "./gemini-client";
import {assistantRequestSchema} from "./schemas/assistant-schemas";
import {AssistantService} from "./services/assistant-service";
import {AccountsRepository} from "./repositories/accounts-repository";

const geminiApiKey = defineSecret("GEMINI_API_KEY");
const geminiModel = defineString("GEMINI_MODEL", {
  default: "gemini-3.8-flash",
});
let assistantService: AssistantService | undefined;

export const financialAssistant = authenticatedCallable(
  assistantRequestSchema,
  async (uid, input) => {
    assistantService ??= new AssistantService(
      createGeminiClient(geminiApiKey.value(), geminiModel.value()),
      new AccountsRepository(firestore),
    );
    return assistantService.reply(uid, input);
  },
  {region: "us-central1", timeoutSeconds: 50, secrets: [geminiApiKey]},
);
