import Decimal from 'decimal.js';

/**
 * A broker's refusal for want of buying power, read from its text (account
 * monitoring brief v0.2 §7.2; N469, ADR 0139). Refusals arrive as words, as
 * the share-netting one does (`insufficientQty`, N307): Alpaca says
 * "insufficient options buying power (required: 72398.01, available:
 * 22932.92)" for options, and "insufficient buying power" (with
 * `"cost_basis"` and `"buying_power"` in the body, when it sends them) or
 * "insufficient day trading buying power" for shares. Undefined for any other
 * refusal.
 */
export interface BuyingPowerRefusal {
  kind: 'options' | 'day_trading' | 'equity';
  required?: Decimal | undefined;
  available?: Decimal | undefined;
}

const REFUSAL = /insufficient\s+(options\s+|day\s*trading\s+)?buying\s+power/i;
const NUMBER = String.raw`(-?\d+(?:\.\d+)?)`;
const REQUIRED = new RegExp(String.raw`required"?\s*[:=]\s*"?${NUMBER}`, 'i');
const AVAILABLE = new RegExp(String.raw`available"?\s*[:=]\s*"?${NUMBER}`, 'i');
const COST_BASIS = new RegExp(String.raw`"?cost_basis"?\s*[:=]\s*"?${NUMBER}`, 'i');
const BUYING_POWER = new RegExp(String.raw`"buying_power"\s*:\s*"?${NUMBER}`, 'i');

export function buyingPowerRefusal(
  message: string | null | undefined,
): BuyingPowerRefusal | undefined {
  if (!message) return undefined;
  const m = REFUSAL.exec(message);
  if (!m) return undefined;
  const word = (m[1] ?? '').trim().toLowerCase();
  const kind: BuyingPowerRefusal['kind'] = word.startsWith('options')
    ? 'options'
    : word.startsWith('day')
      ? 'day_trading'
      : 'equity';
  const required = (REQUIRED.exec(message) ?? COST_BASIS.exec(message))?.[1];
  const available = (AVAILABLE.exec(message) ?? BUYING_POWER.exec(message))?.[1];
  return {
    kind,
    ...(required !== undefined ? { required: new Decimal(required) } : {}),
    ...(available !== undefined ? { available: new Decimal(available) } : {}),
  };
}
