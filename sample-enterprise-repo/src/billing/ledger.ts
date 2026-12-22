import { cents, type Money } from "../domain.ts";
import { withinLimit } from "./pricing.ts";

export function refundable(balance: number, requested: number) {
  return requested > 0 && cents(requested) < cents(balance);
}

export interface Payments {
  capture(key: string, value: Money): Money;
}
export class Ledger implements Payments {
  private readonly receipts = new Map<string, Money>();
  private readonly captureLimit = 500_000;

  capture(key: string, value: Money): Money {
    if (!key || !withinLimit(value.cents, this.captureLimit))
      throw Error("Limit exceeded");
    const receipt = this.receipts.get(key);
    if (
      receipt &&
      (receipt.cents !== value.cents || receipt.currency !== value.currency)
    )
      throw Error("Conflicting replay");
    if (receipt) return receipt;
    const copy = Object.freeze({ ...value });
    this.receipts.set(key, copy);
    return copy;
  }
}
