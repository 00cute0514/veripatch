export type Money = Readonly<{ cents: number; currency: "USD" | "EUR" }>;
export type Actor = {
  tenant: string;
  role: "owner" | "operator" | "viewer";
  expiresAt: number;
  revoked: boolean;
};
export type Order = {
  id: string;
  tenant: string;
  quantity: number;
  price: Money;
  status: "draft" | "paid" | "cancelled";
  version: number;
};
export function cents(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error("Invalid amount");
  return value;
}
