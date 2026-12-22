import test from "node:test";
import assert from "node:assert/strict";
import { withinLimit } from "../src/billing/pricing.ts";

test("Accept the exact capture limit", () =>
  assert.equal(withinLimit(500, 500), true));
