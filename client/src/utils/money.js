/**
 * Phase 4D — Canonical money arithmetic (client).
 *
 * Money is stored and transported as a JavaScript `number` (an IEEE-754 double).
 * This module deliberately preserves that representation — it is already the
 * persisted format in Dexie and in every server collection — and centralises the
 * money *rules* that were previously implicit and duplicated across the balance
 * service, the balance-rules summary and the restore reconciliation:
 *
 *   - Bangladeshi Taka (৳ / BDT) is a 2-decimal currency.
 *   - Every monetary value must be a finite number. A non-finite value is never
 *     allowed to poison a balance: reads coerce it to 0, writes reject it.
 *   - Rounding happens ONLY at a defined boundary — an amount or balance is
 *     persisted, or a summary is presented. Intermediate arithmetic is kept
 *     unrounded and rounded once, so error is not compounded (round-once, never
 *     round-repeatedly).
 *   - Ties round half away from zero (commercial rounding) and the rule is
 *     symmetric for debits and credits, so the two legs of a transfer can never
 *     round apart.
 */

export const MONEY_DECIMALS = 2;
export const MONEY_FACTOR = 10 ** MONEY_DECIMALS; // 100
// Half of the smallest displayed unit — the tolerance below which two money
// values are the same amount despite accumulated binary drift.
export const MONEY_TOLERANCE = 0.005;
// Beyond this magnitude a double can no longer represent every minor unit, so
// the value is treated as unsafe for money.
export const MAX_SAFE_MONEY = Number.MAX_SAFE_INTEGER;

export const MONEY_CURRENCY = 'BDT';
export const MONEY_SYMBOL = '৳';
const MONEY_LOCALE = 'en-US';

/** True for a finite number within the safe monetary magnitude. */
export function isSafeMoney(value) {
  const n = Number(value);
  return Number.isFinite(n) && Math.abs(n) <= MAX_SAFE_MONEY;
}

/** A valid transaction amount: finite, strictly positive and safe. */
export function isValidMoneyAmount(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && Math.abs(n) <= MAX_SAFE_MONEY;
}

/** Coerce a stored value to a finite number; anything else counts as 0. */
export function toMoney(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Round to the currency minor unit (2 decimals, half away from zero).
 * A non-finite input yields 0 so it can never propagate.
 */
export function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const scaled = n * MONEY_FACTOR;
  // Correct the binary representation error that would otherwise push a value
  // sitting exactly on a .5 boundary to the wrong side (e.g. 1.005).
  const corrected = scaled + (scaled < 0 ? -1 : 1) * Math.abs(scaled) * Number.EPSILON;
  const rounded = Math.sign(corrected) * Math.round(Math.abs(corrected));
  const result = rounded / MONEY_FACTOR;
  return result === 0 ? 0 : result; // never hand back -0
}

/** a + b, rounded once at the boundary. */
export function addMoney(a, b) {
  return roundMoney(toMoney(a) + toMoney(b));
}

/** a − b, rounded once at the boundary. */
export function subMoney(a, b) {
  return roundMoney(toMoney(a) - toMoney(b));
}

/** Sum a list of amounts, rounding a single time at the end (never per step). */
export function sumMoney(values) {
  if (!Array.isArray(values)) return 0;
  let total = 0;
  for (const v of values) total += toMoney(v);
  return roundMoney(total);
}

/** Equality within half a minor unit — tolerant of accumulated sub-cent drift. */
export function nearlyEqualMoney(a, b, tolerance = MONEY_TOLERANCE) {
  return Math.abs(toMoney(a) - toMoney(b)) <= tolerance;
}

let moneyFormatter = null;
function getMoneyFormatter() {
  if (moneyFormatter === null) {
    moneyFormatter = new Intl.NumberFormat(MONEY_LOCALE, {
      minimumFractionDigits: MONEY_DECIMALS,
      maximumFractionDigits: MONEY_DECIMALS,
    });
  }
  return moneyFormatter;
}

/**
 * Canonical display form: `৳1,234.50`, exactly two decimals, one locale.
 * Display is a boundary, so the value is rounded here (never mid-calculation).
 */
export function formatMoney(value, { withSymbol = true } = {}) {
  const body = getMoneyFormatter().format(roundMoney(value));
  return withSymbol ? `${MONEY_SYMBOL}${body}` : body;
}
