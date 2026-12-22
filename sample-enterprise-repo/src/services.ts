import http from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { canSettle } from "./auth/access.ts";
import { Ledger } from "./billing/ledger.ts";
import { rebate } from "./billing/pricing.ts";
import { validQuantity } from "./orders/rules.ts";
import { cents, type Actor, type Order, type Money } from "./domain.ts";

type Command = { session: string; id: string; version: number };
type Invoice = { key: string; amount: Money };
async function endpoint<I, O>(
  route: string,
  handler: (body: I) => O | Promise<O>,
) {
  const capability = randomUUID();
  const server = http.createServer(async (req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== route ||
      req.headers.authorization !== "Bearer " + capability
    ) {
      res.writeHead(403).end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 8192) throw Error("Payload too large");
      }
      const value = await handler(JSON.parse(body));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(value));
    } catch {
      res.writeHead(409).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close() {
      server.close();
      server.closeAllConnections();
    },
    async request(payload: I): Promise<O> {
      const response = await fetch("http://127.0.0.1:" + port + route, {
        method: "POST",
        headers: {
          authorization: "Bearer " + capability,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw Error("Rejected " + route);
      return (await response.json()) as O;
    },
  };
}

export async function services(
  sessions: ReadonlyMap<string, Actor>,
  orders: readonly Order[],
) {
  const ledger = new Ledger();
  const store = new Map(
    orders.map((order) => [
      JSON.stringify([order.tenant, order.id]),
      structuredClone(order),
    ]),
  );
  const pending = new Set<string>();
  const auth = await endpoint<string, string>("/authorize", (session) => {
    const actor = sessions.get(session);
    if (!actor || !canSettle(actor, actor.tenant, Date.now()))
      throw Error("Unauthorized");
    return actor.tenant;
  });
  const billing = await endpoint<Invoice, Money>(
    "/capture",
    ({ key, amount }) => ledger.capture(key, amount),
  ).catch((e) => {
    auth.close();
    throw e;
  });
  const order = await endpoint<Command, Money>(
    "/settle",
    async ({ session, id, version }) => {
      const tenant = await auth.request(session);
      const key = JSON.stringify([tenant, id]);
      const entry = store.get(key);
      if (
        !entry ||
        entry.status !== "draft" ||
        entry.version !== version ||
        !validQuantity(entry.quantity) ||
        pending.has(key)
      )
        throw Error("Conflict");
      pending.add(key);
      try {
        const gross = {
          ...entry.price,
          cents: cents(entry.price.cents * entry.quantity),
        };
        const amount = { ...gross, cents: gross.cents - rebate(gross, 1000) };
        const receipt = await billing.request({ key, amount });
        store.set(key, { ...entry, status: "paid", version: version + 1 });
        return receipt;
      } finally {
        pending.delete(key);
      }
    },
  ).catch((e) => {
    billing.close();
    auth.close();
    throw e;
  });
  return {
    settle: order.request,
    ports: [order.port, auth.port, billing.port],
    close() {
      order.close();
      billing.close();
      auth.close();
    },
  };
}
