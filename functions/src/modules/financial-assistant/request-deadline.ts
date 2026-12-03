import {performance} from "node:perf_hooks";
import {HttpsError} from "firebase-functions/v2/https";

const OPERATION_TIMEOUT_MS = 40000;

/** Request-local logical deadline; Firestore RPCs may outlive cancellation. */
export class RequestDeadline {
  private readonly controller = new AbortController();
  private readonly expiresAt = performance.now() + OPERATION_TIMEOUT_MS;
  private readonly timer = setTimeout(() => this.abort(), OPERATION_TIMEOUT_MS);

  /** @return {AbortSignal} Shared cancellation signal for this request. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** @return {number} Remaining monotonic budget, or a sanitized timeout. */
  remainingMs(): number {
    const remaining = Math.ceil(this.expiresAt - performance.now());
    if (remaining <= 0) this.abort();
    this.signal.throwIfAborted();
    return remaining;
  }

  /**
   * Stops waiting without processing late values or leaving rejected promises.
   * @param {Function} operation One operation, never retried here.
   * @return {Promise<T>} Result within this request's budget.
   */
  wait<T>(operation: () => Promise<T>): Promise<T> {
    this.remainingMs();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        settled = true;
        this.signal.removeEventListener("abort", onAbort);
        reject(this.signal.reason);
      };
      this.signal.addEventListener("abort", onAbort, {once: true});
      const complete = (outcome: {value: T} | {error: unknown}) => {
        if (settled) return;
        this.signal.removeEventListener("abort", onAbort);
        settled = true;
        try {
          this.remainingMs();
          if ("error" in outcome) reject(outcome.error);
          else resolve(outcome.value);
        } catch (timeout: unknown) {
          reject(timeout);
        }
      };
      Promise.resolve().then(() => {
        this.remainingMs();
        return operation();
      }).then(
        (value) => complete({value}),
        (error: unknown) => complete({error}),
      );
    });
  }

  /** Releases the timer after the complete logical operation finishes. */
  dispose(): void {
    clearTimeout(this.timer);
  }

  /** Cancels Gemini and rejects waiters using only a safe public error. */
  private abort(): void {
    this.controller.abort(new HttpsError(
      "deadline-exceeded", "Assistant request timed out.",
    ));
  }
}
