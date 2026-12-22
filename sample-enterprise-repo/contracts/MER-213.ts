import test from "node:test";
import assert from "node:assert/strict";
import { refundable } from "../src/billing/ledger.ts";

test("Allow a full refund", () => assert.equal(refundable(50, 50), true));
