import test from "node:test";
import assert from "node:assert/strict";
import { isActive } from "../src/auth/access.ts";

test("Expire sessions at the deadline", () =>
  assert.equal(
    isActive({ role: "owner", tenant: "a", expiresAt: 10, revoked: false }, 10),
    false,
  ));
