import { cents, type Order } from "../domain.ts";

export function validQuantity(quantity: number) {
  return Number.isSafeInteger(quantity) && quantity >= 0;
}

export function canCancel(order: Order) {
  return order.status !== "paid";
}

export function reserve(stock: number, requested: number) {
  if (!validQuantity(requested)) throw Error("Invalid quantity");
  return cents(stock) > requested;
}

export function retryDelay(attempt: number, ceilingMs: number) {
  return Math.max(ceilingMs, 100 * 2 ** attempt);
}
