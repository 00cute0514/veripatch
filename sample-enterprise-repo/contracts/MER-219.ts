import test from "node:test";
import assert from "node:assert/strict";
import { reserve } from "../src/orders/rules.ts";

test("Reserve the last unit", () => assert.equal(reserve(1, 1), true));
