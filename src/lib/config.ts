/**
 * Runtime configuration read from the environment. All values have safe
 * defaults so the app boots with no env vars at all (dev fallback mode).
 */

export const DEFAULT_MAX_STEPS = 20;
export const DEFAULT_STEP_TIMEOUT_MS = 10_000;

export type StorageMode = "turso" | "jsonl";

function readIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function maxSteps(): number {
  return readIntEnv("FLOWLOCK_MAX_STEPS", DEFAULT_MAX_STEPS);
}

export function stepTimeoutMs(): number {
  return readIntEnv("FLOWLOCK_STEP_TIMEOUT_MS", DEFAULT_STEP_TIMEOUT_MS);
}

export function tursoDatabaseUrl(): string | undefined {
  const raw = process.env.TURSO_DATABASE_URL;
  return raw !== undefined && raw.trim() !== "" ? raw.trim() : undefined;
}

export function tursoAuthToken(): string | undefined {
  const raw = process.env.TURSO_AUTH_TOKEN;
  return raw !== undefined && raw.trim() !== "" ? raw.trim() : undefined;
}

export function devStorePath(): string {
  const raw = process.env.DEV_STORE_PATH;
  return raw !== undefined && raw.trim() !== "" ? raw.trim() : "data/flowlock.jsonl";
}

/**
 * Registration mode. FLOWLOCK_REGISTRATION=closed disables POST
 * /api/auth/register (409); anything else (or unset) is open. Operators who
 * want an owner-only instance set it to closed after creating the first
 * account — the first registered user always becomes the owner.
 */
export function registrationOpen(): boolean {
  const raw = process.env.FLOWLOCK_REGISTRATION;
  if (raw === undefined || raw.trim() === "") return true;
  return raw.trim().toLowerCase() !== "closed";
}

/** Shared secret required as `Authorization: Bearer <secret>` on POST /api/scheduler/tick. */
export function schedulerSecret(): string | undefined {
  const raw = process.env.FLOWLOCK_SCHEDULER_SECRET;
  return raw !== undefined && raw.trim() !== "" ? raw.trim() : undefined;
}

/** Sign-in rate limit per client IP (in-memory, best-effort in serverless). */
export function signInRateLimit(): { limit: number; windowMs: number } {
  return {
    limit: readIntEnv("FLOWLOCK_SIGNIN_RATE_LIMIT", 10),
    windowMs: readIntEnv("FLOWLOCK_SIGNIN_RATE_WINDOW_MS", 5 * 60_000),
  };
}

/**
 * Turso is only used when BOTH the database URL and the auth token are set.
 * Otherwise the JSONL dev fallback is active and the UI shows a banner.
 */
export function storageMode(): StorageMode {
  return tursoDatabaseUrl() !== undefined && tursoAuthToken() !== undefined ? "turso" : "jsonl";
}
