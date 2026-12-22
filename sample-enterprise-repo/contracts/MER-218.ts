import test from "node:test";
import assert from "node:assert/strict";
import { canCancel } from "../src/orders/rules.ts";

test("Prevent a second cancellation", () =>
  assert.equal(
    canCancel({
      tenant: "a",
      id: "x",
      quantity: 1,
      price: { cents: 90, currency: "USD" },
      status: "cancelled",
      version: 2,
    }),
    false,
  ));
