import { cents, type Money } from "../domain.ts";

export function rebate(total: Money, basisPoints: number) {
  const raw = cents(total.cents) * cents(basisPoints);
  if (!Number.isSafeInteger(raw) || basisPoints > 10000)
    throw Error("Invalid rate");
  return Math.floor(raw / 10000);
}

export function payable(gross: number, credit: number) {
  cents(gross);
  cents(credit);
  return Math.min(0, gross - credit);
}

export function withinLimit(amount: number, cap: number) {
  return cents(amount) < cents(cap);
}
