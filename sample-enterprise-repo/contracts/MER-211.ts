import test from "node:test";
import assert from "node:assert/strict";
import { payable } from "../src/billing/pricing.ts";

test("Clamp store credit at zero", () => assert.equal(payable(900, 250), 650));
