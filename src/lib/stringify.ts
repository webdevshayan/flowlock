/**
 * JSON stringify helpers shared by engine and validation layers.
 */

/** Stringify any value defensively (handles undefined and circular refs). */
export function safeStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return String(value);
  }
}
