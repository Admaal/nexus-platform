// Los secretos de Stripe (ADR 0011) y la clave del modelo del agente (ADR 0013) solo viven en los
// secretos de las Edge Functions.
// Este test recorre el código y los builds de las apps: si uno aparece, CI falla.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SECRET_PATTERN = /\b(sk|rk)_(test|live)_[A-Za-z0-9]{8,}|\bwhsec_[A-Za-z0-9]{8,}|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|\bAIza[0-9A-Za-z_-]{30,}|GOOGLE_GENERATIVE_AI_API_KEY|SUPABASE_SERVICE_ROLE_KEY|\bsb_secret_[A-Za-z0-9_-]{8,}|BREVO_API_KEY|\bxkeysib-[A-Za-z0-9_-]{12,}|TURNSTILE_SECRET_KEY/;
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

describe("secretos de Stripe y del modelo fuera del cliente", () => {
  it("el patrón reconoce claves y nombres de secreto", () => {
    expect(leaks("const k = 'sk_test_51AbCdEfGhIj'")).toBe(true);
    expect(leaks("sk_live_abcdefghijk")).toBe(true);
    expect(leaks("whsec_abcdefghijkl")).toBe(true);
    expect(leaks("import.meta.env.STRIPE_SECRET_KEY")).toBe(true);
    expect(leaks("https://checkout.stripe.com/c/pay/cs_test_1")).toBe(false);
  });

  it("también reconoce la clave del modelo del agente (ADR 0013)", () => {
    expect(leaks("const k = 'AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUv'")).toBe(true);
    expect(leaks("import.meta.env.GOOGLE_GENERATIVE_AI_API_KEY")).toBe(true);
    expect(leaks("support-agent")).toBe(false);
  });

  it("reconoce claves de servidor (Supabase, Brevo y Turnstile)", () => {
    expect(leaks("SUPABASE_SERVICE_ROLE_KEY")).toBe(true);
    expect(leaks("sb_secret_1234567890abcdef")).toBe(true);
    expect(leaks("BREVO_API_KEY")).toBe(true);
    expect(leaks("xkeysib-1234567890abcdef12345678")).toBe(true);
    expect(leaks("TURNSTILE_SECRET_KEY")).toBe(true);
    expect(leaks("VITE_TURNSTILE_SITE_KEY")).toBe(false);
    expect(leaks("VITE_SUPABASE_ANON_KEY")).toBe(false);
  });

  it("ninguna app ni su build contiene un secreto", () => {
    if (process.env.CI === "true") {
      const missing = SCANNED.filter((dir) => !existsSync(join(APPS, dir)));
      expect(missing).toEqual([]);
    }
    const offenders = SCANNED.flatMap((dir) => files(join(APPS, dir)))
      .filter((path) => !path.endsWith(SELF))
      .filter((path) => leaks(readFileSync(path, "utf8")));

    expect(offenders).toEqual([]);
  });
});
