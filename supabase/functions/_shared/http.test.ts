import { describe, expect, it } from "vitest";
import {
  allowedOriginsFromEnv,
  clientIp,
  corsHeadersFor,
  createTimedFetch,
  json,
  parsePositiveIntEnv,
  readTextWithLimit,
  redact,
  sha256Hex,
  timingSafeEqualStrings,
} from "./http.ts";

describe("_shared/http", () => {
  it("timingSafeEqualStrings compara secretos en tiempo constante sin falsos positivos", async () => {
    expect(await timingSafeEqualStrings("mi-secreto-123", "mi-secreto-123")).toBe(true);
    expect(await timingSafeEqualStrings("mi-secreto-123", "mi-secreto-124")).toBe(false);
    expect(await timingSafeEqualStrings("corto", "mucho-mas-largo")).toBe(false);
    expect(await timingSafeEqualStrings("", "")).toBe(true);
  });

  it("sha256Hex genera 64 caracteres hex deterministas", async () => {
    const h1 = await sha256Hex("salt:1.2.3.4");
    const h2 = await sha256Hex("salt:1.2.3.4");
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(await sha256Hex("salt:1.2.3.5")).not.toBe(h1);
  });

  it("parsePositiveIntEnv devuelve fallback ante vacío, NaN, 0 o negativos", () => {
    expect(parsePositiveIntEnv("15", 5)).toBe(15);
    expect(parsePositiveIntEnv(undefined, 5)).toBe(5);
    expect(parsePositiveIntEnv("", 5)).toBe(5);
    expect(parsePositiveIntEnv("abc", 5)).toBe(5);
    expect(parsePositiveIntEnv("0", 5)).toBe(5);
    expect(parsePositiveIntEnv("-3", 5)).toBe(5);
    expect(parsePositiveIntEnv("2.5", 5)).toBe(5);
  });

  it("readTextWithLimit rechaza payloads mayores al límite con 413 (por Content-Length y por stream)", async () => {
    const okReq = new Request("https://example.test", { method: "POST", body: "hola" });
    expect(await readTextWithLimit(okReq, 10)).toEqual({ ok: true, text: "hola" });

    const byHeader = new Request("https://example.test", {
      method: "POST",
      headers: { "Content-Length": "999" },
      body: "corto",
    });
    expect(await readTextWithLimit(byHeader, 10)).toEqual({ ok: false, status: 413 });

    const byBody = new Request("https://example.test", { method: "POST", body: "x".repeat(32) });
    expect(await readTextWithLimit(byBody, 10)).toEqual({ ok: false, status: 413 });
  });

  it("corsHeadersFor solo refleja orígenes permitidos con Vary: Origin y json sin CORS omite Access-Control-*", () => {
    const allowed = allowedOriginsFromEnv((k) => ({
      STORE_URL: "https://tienda.example.com/",
      FLEET_TRACKING_URL: "https://flota.example.com",
      ALLOWED_ORIGINS: "https://preview.example.com, invalid-origin",
    }[k]));
    expect(allowed).toEqual([
      "https://tienda.example.com",
      "https://flota.example.com",
      "https://preview.example.com",
    ]);

    const goodReq = new Request("https://api.test", { headers: { Origin: "https://tienda.example.com" } });
    const good = corsHeadersFor(goodReq, allowed);
    expect(good["Access-Control-Allow-Origin"]).toBe("https://tienda.example.com");
    expect(good["Vary"]).toBe("Origin");

    const evilReq = new Request("https://api.test", { headers: { Origin: "https://evil.example.com" } });
    const evil = corsHeadersFor(evilReq, allowed);
    expect(evil["Access-Control-Allow-Origin"]).toBeUndefined();

    const s2s = json({ ok: true }, 200, { cors: false });
    expect(s2s.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(s2s.headers.get("Cache-Control")).toBe("no-store");
    expect(s2s.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("clientIp valida formato IPv4/IPv6 estricto, acepta IPv4-mapeadas y normaliza minúsculas", () => {
    expect(clientIp(new Headers({ "cf-connecting-ip": "198.51.100.4" }))).toBe("198.51.100.4");
    expect(clientIp(new Headers({ "cf-connecting-ip": "2001:DB8::1" }))).toBe("2001:db8::1");
    expect(clientIp(new Headers({ "cf-connecting-ip": "::ffff:203.0.113.5" }))).toBe("::ffff:203.0.113.5");
    expect(clientIp(new Headers({ "cf-connecting-ip": "not-an-ip", "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(new Headers({ "cf-connecting-ip": "999.999.999.999" }))).toBeNull();
    expect(clientIp(new Headers({ "cf-connecting-ip": ":" }))).toBeNull();
    expect(clientIp(new Headers({ "cf-connecting-ip": ":::" }))).toBeNull();
    expect(clientIp(new Headers({ "cf-connecting-ip": "deadbeef:deadbeef" }))).toBeNull();
    expect(clientIp(new Headers({ "x-forwarded-for": "spoof; drop table" }))).toBeNull();
  });

  it("redact oculta secretos de Stripe, Langfuse, Brevo, Gemini, JWT y parámetros ?key=", () => {
    const raw = "whsec_abcdef123456 pk-lf-1234567890 sk-lf-1234567890 xkeysib-abcdef123456 https://api.test?key=secret12345&ok=1";
    const out = redact(raw);
    expect(out).not.toContain("whsec_abcdef");
    expect(out).not.toContain("pk-lf-123456");
    expect(out).not.toContain("sk-lf-123456");
    expect(out).not.toContain("xkeysib-abcdef");
    expect(out).not.toContain("secret12345");
    expect(out).toContain("ok=1");
  });

  it("createTimedFetch inyecta AbortSignal cuando la llamada no aporta uno", async () => {
    let seenSignal: AbortSignal | undefined;
    const baseFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return new Response("ok");
    }) as typeof fetch;

    const timed = createTimedFetch(5_000, baseFetch);
    await timed("https://example.test");
    expect(seenSignal).toBeInstanceOf(AbortSignal);
  });
});
