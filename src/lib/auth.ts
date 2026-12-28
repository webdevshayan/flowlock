/**
 * Authentication core: password hashing (node:crypto scrypt), session
 * tokens, and cookie serialization. No framework imports — route handlers
 * and server components share this module; only storage access goes through
 * the Store interface, so auth works identically on Turso and the JSONL
 * dev fallback.
 */

import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { ValidationError } from "./errors";

const scrypt = promisify(scryptCallback) as (
  password: string | Buffer,
  salt: string | Buffer,
  keylen: number,
  options: { N: number; r: number; p: number }
) => Promise<Buffer>;

export const SCRYPT_N = 16_384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

/** Sanity caps for parameters parsed out of a stored hash (DoS guard). */
const MAX_SCRYPT_N = 1 << 20;
const MAX_SCRYPT_R = 64;

export const SESSION_COOKIE = "flowlock_session";
/** 30 days, in ms. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export const MIN_PASSWORD_CHARS = 10;
export const MAX_PASSWORD_CHARS = 200;
export const MAX_EMAIL_CHARS = 254;

/** Pragmatic email shape: one @, non-empty local part, dotted domain. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Hash a password into `scrypt$N$r$p$salt$hash` (base64 salt and derived
 * key, random 16-byte salt per password). Async scrypt keeps the event loop
 * free; parameters are embedded so they can evolve without breaking old
 * hashes.
 */
export async function hashPassword(password: string): Promise<string> {
  assertPasswordShape(password);
  const salt = randomBytes(16);
  const derived = await scrypt(password.normalize("NFKC"), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

/**
 * Constant-time password verification against a stored
 * `scrypt$N$r$p$salt$hash` string. Returns false (never throws) for
 * malformed hashes — an unknown email can be answered with the same generic
 * error without leaking which part failed.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const n = Number.parseInt(parts[1] ?? "", 10);
  const r = Number.parseInt(parts[2] ?? "", 10);
  const p = Number.parseInt(parts[3] ?? "", 10);
  if (
    !Number.isFinite(n) ||
    !Number.isFinite(r) ||
    !Number.isFinite(p) ||
    n < SCRYPT_N ||
    n > MAX_SCRYPT_N ||
    r < 1 ||
    r > MAX_SCRYPT_R ||
    p < 1
  ) {
    return false;
  }
  const salt = Buffer.from(parts[4] ?? "", "base64");
  const expected = Buffer.from(parts[5] ?? "", "base64");
  if (salt.length !== 16 || expected.length === 0) return false;
  try {
    const derived = await scrypt(password.normalize("NFKC"), salt, expected.length, { N: n, r, p });
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function assertValidEmail(email: unknown): string {
  if (typeof email !== "string") throw new ValidationError("email must be a string");
  const trimmed = email.trim().toLowerCase();
  if (trimmed === "") throw new ValidationError("email must not be empty");
  if (trimmed.length > MAX_EMAIL_CHARS) {
    throw new ValidationError(`email must be at most ${MAX_EMAIL_CHARS} chars`);
  }
  if (!EMAIL_PATTERN.test(trimmed)) {
    throw new ValidationError("email is not valid (expected name@domain.tld)");
  }
  return trimmed;
}

export function assertPasswordShape(password: unknown): string {
  if (typeof password !== "string") throw new ValidationError("password must be a string");
  if (password.length < MIN_PASSWORD_CHARS) {
    throw new ValidationError(`password must be at least ${MIN_PASSWORD_CHARS} chars`);
  }
  if (password.length > MAX_PASSWORD_CHARS) {
    throw new ValidationError(`password must be at most ${MAX_PASSWORD_CHARS} chars`);
  }
  return password;
}

/**
 * A fresh session token: 32 random bytes, base64url. Only its SHA-256 is
 * persisted, so a store leak does not leak usable sessions.
 */
export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 hex of a session token — the value persisted in the store. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** `Set-Cookie` value that establishes the session cookie. */
export function sessionCookieHeader(token: string): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_SECONDS}${secure}`;
}

/** `Set-Cookie` value that clears the session cookie. */
export function clearSessionCookieHeader(): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}`;
}

/** Extract the raw session token from a request's Cookie header, or null. */
export function tokenFromRequest(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (header === null) return null;
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator === -1) continue;
    const name = pair.slice(0, separator).trim();
    if (name !== SESSION_COOKIE) continue;
    const value = pair.slice(separator + 1).trim();
    return value === "" ? null : decodeURIComponent(value);
  }
  return null;
}

/** Client IP for rate limiting: first X-Forwarded-For hop, else a fixed key. */
export function clientIpKey(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded !== null) {
    const first = forwarded.split(",")[0]?.trim();
    if (first !== undefined && first !== "") return first;
  }
  return "unknown";
}
