// Los secretos de Stripe solo viven en los secretos de las Edge Functions (ADR 0011).
// Este test recorre el código y los builds de las apps: si uno aparece, CI falla.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SECRET_PATTERN = /\b(sk|rk)_(test|live)_[A-Za-z0-9]{8,}|\bwhsec_[A-Za-z0-9]{8,}|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET/;
const APPS = resolve(__dirname, "../../..");
const SCANNED = ["store/src", "store/dist", "fleet/src", "fleet/dist"];
const SELF = "noStripeSecrets.test.ts";

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

export function leaks(text: string): boolean {
  return SECRET_PATTERN.test(text);
}

describe("secretos de Stripe fuera del cliente", () => {
  it("el patrón reconoce claves y nombres de secreto", () => {
    expect(leaks("const k = 'sk_test_51AbCdEfGhIj'")).toBe(true);
    expect(leaks("sk_live_abcdefghijk")).toBe(true);
    expect(leaks("whsec_abcdefghijkl")).toBe(true);
    expect(leaks("import.meta.env.STRIPE_SECRET_KEY")).toBe(true);
    expect(leaks("https://checkout.stripe.com/c/pay/cs_test_1")).toBe(false);
  });

  it("ninguna app ni su build contiene un secreto de Stripe", () => {
    const offenders = SCANNED.flatMap((dir) => files(join(APPS, dir)))
      .filter((path) => !path.endsWith(SELF))
      .filter((path) => leaks(readFileSync(path, "utf8")));

    expect(offenders).toEqual([]);
  });
});
