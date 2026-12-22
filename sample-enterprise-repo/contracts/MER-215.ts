import test from "node:test";
import assert from "node:assert/strict";
import { canSettle } from "../src/auth/access.ts";

test("Restore operator settlement rights", () =>
  assert.equal(
    canSettle(
      { role: "operator", tenant: "a", expiresAt: 20, revoked: false },
      "a",
      10,
    ),
    true,
  ));
