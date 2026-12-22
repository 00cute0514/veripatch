import test from "node:test";
import assert from "node:assert/strict";
import { rebate } from "../src/billing/pricing.ts";

test("Round discounts to the nearest cent", () =>
  assert.equal(rebate({ cents: 15, currency: "USD" }, 1000), 2));
