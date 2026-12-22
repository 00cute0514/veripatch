import test from "node:test";
import assert from "node:assert/strict";
import { validQuantity } from "../src/orders/rules.ts";

test("Reject empty order lines", () => assert.equal(validQuantity(0), false));
