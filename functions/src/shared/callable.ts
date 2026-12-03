import {logger} from "firebase-functions";
import {CallableOptions, HttpsError, onCall} from "firebase-functions/v2/https";
import {z} from "zod";

const TEMPORARY_ERROR_CODES = new Set<unknown>([
  4, 8, 10, 14,
  "deadline-exceeded", "resource-exhausted", "aborted", "unavailable",
]);

/**
 * Validates callable requests without leaking SDK errors to clients.
 * @param {z.ZodType} schema Request contract.
 * @param {Function} handler Authenticated operation.
 * @param {CallableOptions} options Per-function runtime options.
 * @return {Function} Callable function.
 */
export function authenticatedCallable<Input, Output>(
  schema: z.ZodType<Input>,
  handler: (uid: string, input: Input) => Promise<Output>,
  options?: CallableOptions<unknown>,
) {
  return onCall<unknown>(options ?? {}, async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Authentication is required.");
    }

    const parsed = schema.safeParse(request.data);
    if (!parsed.success) {
      throw new HttpsError("invalid-argument", "Invalid request data.");
    }

    try {
      return await handler(request.auth.uid, parsed.data);
    } catch (error: unknown) {
      if (error instanceof HttpsError) {
        throw error;
      }

      const code = typeof error === "object" && error !== null &&
        "code" in error ? error.code : undefined;
      const temporary = TEMPORARY_ERROR_CODES.has(code);
      logger.error("Callable operation failed.", {
        code: temporary ? "unavailable" : "internal",
      });
      throw new HttpsError(
        temporary ? "unavailable" : "internal",
        temporary ? "Service temporarily unavailable." : "Operation failed.",
      );
    }
  });
}
