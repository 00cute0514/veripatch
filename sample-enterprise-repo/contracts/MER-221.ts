import test from "node:test";
import assert from "node:assert/strict";
import { needsUpgrade } from "../src/migrations/version.ts";

test("Skip current schema versions", () =>
  assert.equal(needsUpgrade(4, 4), false));
