/**
 * Minimal 5-field cron parser and next-fire computation, UTC only.
 *
 * Supported syntax (minute-granularity, standard cron field order):
 *   minute hour day-of-month month day-of-week
 * Each field accepts comma-separated terms of: a star (match all), a star
 * with a step suffix (star, slash, n), a plain number, a range (a-b), and a
 * range with a step (a-b, slash, n). Day-of-week accepts 0-7 with both 0 and
 * 7 meaning Sunday. No names (@hourly, JAN), no seconds, no year fields —
 * the error messages say exactly which field failed and why.
 *
 * Semantics notes (documented, deliberate):
 * - Everything is evaluated in UTC. There is no DST handling: an "03:30"
 *   cron fires at 03:30 UTC every day, even on DST-shift days.
 * - When both day-of-month and day-of-week are restricted (not a star), the
 *   Vixie-cron OR rule applies: the day matches if either field matches.
 * - A combination that can never fire (e.g. "0 0 30 2 *") yields `null`
 *   from nextCronFire after the search horizon; callers decide fallback.
 */

import { ValidationError } from "./errors";

export interface CronFields {
  minute: readonly number[];
  hour: readonly number[];
  dom: readonly number[];
  month: readonly number[];
  dow: readonly number[];
  /** True when the day-of-month field is restricted (not `*`). */
  domRestricted: boolean;
  /** True when the day-of-week field is restricted (not `*`). */
  dowRestricted: boolean;
}

interface FieldRange {
  min: number;
  max: number;
}

const RANGES: Record<"minute" | "hour" | "dom" | "month" | "dow", FieldRange> = {
  minute: { min: 0, max: 59 },
  hour: { min: 0, max: 23 },
  dom: { min: 1, max: 31 },
  month: { min: 1, max: 12 },
  dow: { min: 0, max: 7 },
};

const FIELD_NAMES: Record<keyof typeof RANGES, string> = {
  minute: "minute",
  hour: "hour",
  dom: "day-of-month",
  month: "month",
  dow: "day-of-week",
};

const FIELD_ORDER: Array<keyof typeof RANGES> = ["minute", "hour", "dom", "month", "dow"];

/** Number of years to search for the next fire before giving up (leap-day gaps are at most 8 years). */
const SEARCH_HORIZON_YEARS = 8;
/** Hard cap on loop iterations; with month/day/hour jumps this is never reached for valid crons. */
const MAX_ITERATIONS = 20_000;

function parseField(expr: string, field: keyof typeof RANGES): number[] {
  const range = RANGES[field];
  const name = FIELD_NAMES[field];
  const values = new Set<number>();
  for (const term of expr.split(",")) {
    if (term === "") {
      throw new ValidationError(`cron ${name} field has an empty term in "${expr}"`);
    }
    let body = term;
    let step = 1;
    const slashIndex = term.indexOf("/");
    if (slashIndex !== -1) {
      body = term.slice(0, slashIndex);
      const stepRaw = term.slice(slashIndex + 1);
      if (!/^\d+$/.test(stepRaw)) {
        throw new ValidationError(`cron ${name} field step "${stepRaw}" must be a positive integer`);
      }
      step = Number.parseInt(stepRaw, 10);
      if (step === 0) {
        throw new ValidationError(`cron ${name} field step must be at least 1, got "${stepRaw}"`);
      }
    }
    let lo = range.min;
    let hi = range.max;
    if (body !== "*") {
      const rangeMatch = /^(\d+)(-(\d+))?$/.exec(body);
      if (rangeMatch === null) {
        throw new ValidationError(
          `cron ${name} field term "${body}" is not a number, range (a-b), a star, or a star with a step`
        );
      }
      lo = Number.parseInt(rangeMatch[1] as string, 10);
      hi = rangeMatch[3] !== undefined ? Number.parseInt(rangeMatch[3], 10) : lo;
      if (lo < range.min || lo > range.max || hi < range.min || hi > range.max) {
        throw new ValidationError(
          `cron ${name} field value ${body} is out of range ${range.min}-${range.max}`
        );
      }
      if (hi < lo) {
        throw new ValidationError(
          `cron ${name} field range ${lo}-${hi} is reversed (${range.min}-${range.max})`
        );
      }
    }
    for (let value = lo; value <= hi; value += step) {
      values.add(field === "dow" && value === 7 ? 0 : value);
    }
  }
  if (values.size === 0) {
    throw new ValidationError(`cron ${name} field "${expr}" matches no values`);
  }
  return [...values].sort((a, b) => a - b);
}

/** Parse a 5-field cron expression, throwing a specific ValidationError on any problem. */
export function parseCronExpression(expression: string): CronFields {
  const trimmed = expression.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new ValidationError(
      `cron expression must have exactly 5 space-separated fields (minute hour day-of-month month day-of-week), got ${fields.length}`
    );
  }
  const [minute, hour, dom, month, dow] = fields as [
    string,
    string,
    string,
    string,
    string
  ];
  const domValues = parseField(dom, "dom");
  const dowValues = parseField(dow, "dow");
  return {
    minute: parseField(minute, "minute"),
    hour: parseField(hour, "hour"),
    dom: domValues,
    month: parseField(month, "month"),
    dow: dowValues,
    domRestricted: dom !== "*",
    dowRestricted: dow !== "*",
  };
}

function monthMatches(fields: CronFields, date: Date): boolean {
  return fields.month.includes(date.getUTCMonth() + 1);
}

function dayMatches(fields: CronFields, date: Date): boolean {
  const domOk = fields.dom.includes(date.getUTCDate());
  const dowOk = fields.dow.includes(date.getUTCDay());
  if (fields.domRestricted && fields.dowRestricted) {
    // Vixie cron OR rule when both day fields are restricted.
    return domOk || dowOk;
  }
  if (fields.domRestricted) return domOk;
  if (fields.dowRestricted) return dowOk;
  return true;
}

/**
 * Next fire time strictly after `afterMs`, in UTC, minute granularity.
 * Returns null when no fire exists within the search horizon (e.g. a
 * cron pinned to February 30th).
 */
export function nextCronFire(fields: CronFields, afterMs: number): number | null {
  const date = new Date(afterMs);
  date.setUTCSeconds(0, 0);
  date.setUTCMinutes(date.getUTCMinutes() + 1);
  const horizon = new Date(afterMs);
  horizon.setUTCFullYear(horizon.getUTCFullYear() + SEARCH_HORIZON_YEARS);

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if (date.getTime() > horizon.getTime()) return null;
    if (!monthMatches(fields, date)) {
      // Jump to the first minute of the next month.
      date.setUTCMonth(date.getUTCMonth() + 1, 1);
      date.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(fields, date)) {
      // Jump to midnight of the next day.
      date.setUTCDate(date.getUTCDate() + 1);
      date.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!fields.hour.includes(date.getUTCHours())) {
      // Jump to the top of the next hour (same day scan continues).
      date.setUTCHours(date.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!fields.minute.includes(date.getUTCMinutes())) {
      date.setUTCMinutes(date.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return date.getTime();
  }
  return null;
}

/** True when the string is a syntactically valid 5-field cron expression. */
export function isValidCronExpression(expression: string): boolean {
  try {
    parseCronExpression(expression);
    return true;
  } catch {
    return false;
  }
}
