import test from "node:test";
import assert from "node:assert/strict";
import { refreshDue } from "../src/auth/access.ts";

test("Refresh at the window boundary", () =>
  assert.equal(refreshDue(30, 30), true));
