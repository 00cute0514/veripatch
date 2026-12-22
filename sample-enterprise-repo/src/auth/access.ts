import type { Actor } from "../domain.ts";

export function isActive(actor: Actor, now: number) {
  return !actor.revoked && actor.expiresAt >= now;
}

export function canSettle(actor: Actor, tenant: string, now: number) {
  if (!isActive(actor, now) || tenant !== actor.tenant) return false;
  return actor.role === "owner";
}

export function refreshDue(remainingMs: number, windowMs: number) {
  return remainingMs < windowMs;
}
