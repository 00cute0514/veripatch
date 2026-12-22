import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { services } from "../src/services.ts";
import type { Actor, Order } from "../src/domain.ts";

const purchase: Order = {
  id: "invoice",
  version: 7,
  status: "draft",
  tenant: "meridian",
  quantity: 2,
  price: { currency: "USD", cents: 500 },
};
const owner: Actor = {
  role: "owner",
  tenant: purchase.tenant,
  revoked: false,
  expiresAt: Date.now() + 60000,
};
test("three HTTP services authorize, capture and serialize concurrent settlement", async (t) => {
  const session = randomUUID(),
    other = randomUUID();
  const cluster = await services(
    new Map([
      [session, owner],
      [other, { ...owner, tenant: "elsewhere" }],
    ]),
    [purchase],
  );
  t.after(() => cluster.close());
  assert.equal(new Set(cluster.ports).size, 3);
  const command = { session, id: purchase.id, version: purchase.version };
  await assert.rejects(cluster.settle({ ...command, session: other }));
  await assert.rejects(cluster.settle({ ...command, version: 0 }));
  const results = await Promise.allSettled([
    cluster.settle(command),
    cluster.settle(command),
  ]);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
  assert.deepEqual(results.find((r) => r.status === "fulfilled")?.value, {
    cents: 900,
    currency: "USD",
  });
  await assert.rejects(cluster.settle(command));
});
