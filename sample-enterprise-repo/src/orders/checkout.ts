import { cents, type Order, type Actor } from "../domain.ts";
import { canSettle } from "../auth/access.ts";
import type { Payments } from "../billing/ledger.ts";
import { rebate } from "../billing/pricing.ts";
import { validQuantity } from "./rules.ts";

export class Checkout {
  private readonly orders = new Map<string, Order>();
  private readonly payments: Payments;
  constructor(payments: Payments) {
    this.payments = payments;
  }

  submit(order: Order) {
    const key = JSON.stringify([order.tenant, order.id]);
    if (
      !validQuantity(order.quantity) ||
      order.status !== "draft" ||
      this.orders.has(key)
    )
      throw Error("Invalid order");
    this.orders.set(key, structuredClone(order));
  }

  settle(actor: Actor, id: string, version: number, now: number, discount = 0) {
    const key = JSON.stringify([actor.tenant, id]);
    const order = this.orders.get(key);
    if (!order || !canSettle(actor, order.tenant, now))
      throw Error("No access");
    if (order.version !== version || order.status !== "draft")
      throw Error("Order changed");
    const total = {
      ...order.price,
      cents: cents(order.price.cents * order.quantity),
    };
    const receipt = this.payments.capture(key, {
      ...total,
      cents: total.cents - rebate(total, discount),
    });
    this.orders.set(key, { ...order, status: "paid", version: version + 1 });
    return receipt;
  }
}
