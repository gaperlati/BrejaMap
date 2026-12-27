/**
 * Text coming from clients. Free of Next.js imports so it can be tested with `node --test`.
 */

/**
 * Single-line trimmed string, or "" when the value is missing / not a string. Truncated to maxLen.
 * Control and invisible characters are dropped: they make blank or look-alike names, and Postgres
 * refuses NUL.
 */
export function cleanString(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim()
    .slice(0, maxLen)
    .replace(/\p{Cs}/gu, ""); // half of an emoji cut by slice
}
