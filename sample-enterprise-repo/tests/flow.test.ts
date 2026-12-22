import test from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../src/billing/ledger.ts";
import { Checkout } from "../src/orders/checkout.ts";
import { cents, type Actor, type Order } from "../src/domain.ts";
import { rebate } from "../src/billing/pricing.ts";

const owner: Actor = {
  tenant: "market",
  role: "owner",
  expiresAt: 900,
  revoked: false,
};
const order: Order = {
  tenant: owner.tenant,
  id: "cart",
  price: { cents: 450, currency: "EUR" },
  quantity: 2,
  status: "draft",
  version: 1,
};
function setup() {
  const checkout = new Checkout(new Ledger());
  checkout.submit(order);
  return checkout;
}
test("capture discounted amount once", () => {
  const checkout = setup();
  assert.deepEqual(checkout.settle(owner, "cart", 1, 10, 1000), {
    cents: 810,
    currency: "EUR",
  });
  assert.throws(() => checkout.settle(owner, "cart", 1, 10), /changed/);
});
test("concurrent writers cannot replay old versions", () =>
  assert.throws(() => setup().settle(owner, "cart", 0, 10), /changed/));
test("ambiguous order numbers stay tenant scoped", () =>
  assert.throws(
    () => setup().settle({ ...owner, tenant: "other" }, "cart", 1, 10),
    /access/,
  ));
test("revocation takes precedence", () =>
  assert.throws(
    () => setup().settle({ ...owner, revoked: true }, "cart", 1, 10),
    /access/,
  ));
test("viewers have read access only", () =>
  assert.throws(
    () => setup().settle({ ...owner, role: "viewer" }, "cart", 1, 10),
    /access/,
  ));
test("idempotency key binds the amount and currency", () => {
  const ledger = new Ledger();
  const first = ledger.capture("key", order.price);
  assert.equal(first, ledger.capture("key", order.price));
  assert.throws(
    () => ledger.capture("key", { ...order.price, currency: "USD" }),
    /Conflicting/,
  );
});
test("capture failure leaves draft retryable", () => {
  let offline = true;
  const checkout = new Checkout({
    capture(_, value) {
      if (offline) throw Error("offline");
      return value;
    },
  });
  checkout.submit(order);
  assert.throws(() => checkout.settle(owner, "cart", 1, 10), /offline/);
  offline = false;
  assert.equal(checkout.settle(owner, "cart", 1, 10).cents, 900);
});
test("reject duplicate drafts", () =>
  assert.throws(() => setup().submit(order)));
test("reject fractional cents", () => assert.throws(() => cents(0.01)));
test("reject negative amounts", () => assert.throws(() => cents(-1)));
test("reject discounts over 100 percent", () =>
  assert.throws(() => rebate(order.price, 10001)));
test("reject unsafe intermediates", () =>
  assert.throws(() =>
    rebate({ ...order.price, cents: Number.MAX_SAFE_INTEGER }, 100),
  ));
