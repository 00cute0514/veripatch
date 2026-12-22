import test from "node:test";
import assert from "node:assert/strict";
import { retryDelay } from "../src/orders/rules.ts";

test("Cap delivery backoff", () => assert.equal(retryDelay(8, 2000), 2000));
