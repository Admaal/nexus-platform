import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  allowedOriginsFromEnv,
  clientIp,
  corsHeadersFor,
  createTimedFetch,
  json,
  log,
  parsePositiveIntEnv,
  readJsonWithLimit,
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

    const ext = new AbortController();
    await timed("https://example.test", { signal: ext.signal });
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal).not.toBe(ext.signal);
  });

  it("log() redacta recursivamente secretos (incluidos sb_secret_, 0x4... y X-API-Key)", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      log("error", "test.secret", {
        error: "sb_secret_abcdef12345678 0x4AAAAAAAabcdef123456 X-API-Key: mi-worker-clave-larga",
        nested: { auth: "Basic cGstbGY6c2stbGY=" },
      });
      const printed = String(spy.mock.calls[0]?.[0] ?? "");
      expect(printed).not.toContain("sb_secret_abcdef");
      expect(printed).not.toContain("0x4AAAAAAA");
      expect(printed).not.toContain("mi-worker-clave-larga");
      expect(printed).not.toContain("cGstbGY6c2stbGY=");
    } finally {
      spy.mockRestore();
    }
  });

  it("allowedOriginsFromEnv permite filtrar qué claves de entorno entran y clientIp canoniza IPv6", () => {
    const env = (k: string) => ({
      STORE_URL: "https://tienda.example.com",
      FLEET_TRACKING_URL: "https://flota.example.com",
      ALLOWED_ORIGINS: "https://extra.example.com",
    }[k]);
    expect(allowedOriginsFromEnv(env, ["STORE_URL"])).toEqual([
      "https://tienda.example.com",
      "https://extra.example.com",
    ]);

    expect(clientIp(new Headers({ "cf-connecting-ip": "2001:0db8:0000:0000:0000:0000:0000:0001" }))).toBe("2001:db8::1");
    expect(clientIp(new Headers({ "cf-connecting-ip": "2001:DB8::0001" }))).toBe("2001:db8::1");
  });

  it("readJsonWithLimit parsea, acota tamaño y valida con Zod", async () => {
    const schema = z.object({ ok: z.boolean() });
    const good = await readJsonWithLimit(new Request("https://a.test", { method: "POST", body: "{\"ok\":true}" }), 64, schema);
    expect(good).toEqual({ ok: true, data: { ok: true } });

    const big = await readJsonWithLimit(new Request("https://a.test", { method: "POST", body: "x".repeat(100) }), 10, schema);
    expect(big).toEqual({ ok: false, status: 413, reason: "too-large" });

    const invalid = await readJsonWithLimit(new Request("https://a.test", { method: "POST", body: "{\"ok\":1}" }), 64, schema);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.status).toBe(400);
  });

  it("redact oculta correos electrónicos y allowedOriginsFromEnv bloquea http:// cuando allowHttp es false", () => {
    const out = redact("Error enviando a cliente.prueba+1@example.com desde soporte@nexus.dev");
    expect(out).not.toContain("cliente.prueba+1@example.com");
    expect(out).not.toContain("soporte@nexus.dev");

    const env = (k: string) => ({
      STORE_URL: "http://inseguro.example.com",
      ALLOWED_ORIGINS: "https://seguro.example.com, http://otro.example.com",
    }[k]);
    expect(allowedOriginsFromEnv(env, ["STORE_URL"], { allowHttp: false })).toEqual([
      "https://seguro.example.com",
    ]);
  });
});
