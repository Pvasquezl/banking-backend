/**
 * Converts a decimal GTQ number without rounding invalid fractions.
 * @param {unknown} value Amount or persisted balance in GTQ.
 * @return {number | null} Safe integer cents, or invalid monetary data.
 */
export function toCents(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const match = /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(String(value));
  if (!match) {
    return null;
  }
  const cents = Number(match[1]) * 100 +
    Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

/**
 * Ensures persistence as a GTQ number preserves every computed cent.
 * @param {number} cents Computed integer cents.
 * @return {number | null} Lossless GTQ number, or an unrepresentable result.
 */
export function fromCents(cents: number): number | null {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    return null;
  }
  const value = cents / 100;
  return toCents(value) === cents ? value : null;
}
