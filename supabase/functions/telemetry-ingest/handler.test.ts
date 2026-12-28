import { describe, expect, it, vi } from "vitest";
import { handleTelemetryIngest, type TelemetryIngestDeps } from "./handler.ts";

const ORDER_ID = "11111111-2222-4333-8444-555555555555";
const VALID = JSON.stringify({ truck_id: ORDER_ID, location: { lat: 39.86, lon: -4.02 } });

function req(body = VALID, headers: Record<string, string> = {}) {
  return new Request("https://api.test/telemetry-ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

function makeDeps(overrides: Partial<TelemetryIngestDeps> = {}): TelemetryIngestDeps {
  return {
    rateLimitPerMinute: 60,
    demoTruckId: "demo-truck-1",
    allowedOrigins: ["https://flota.example.com"],
    checkOrderExists: vi.fn(async () => ({ exists: true, error: null })),
    checkRate: vi.fn(async () => ({ allowed: true, error: null })),
    insertTelemetry: vi.fn(async () => ({ error: null })),
    log: vi.fn(),
    ...overrides,
  };
}

describe("telemetry-ingest/handler", () => {
  it("aplica rate limit por IP antes de consultar orders (evita oráculo/DoS)", async () => {
    const checkOrderExists = vi.fn(async () => ({ exists: false, error: null }));
    const checkRate = vi.fn(async (key: string) => ({ allowed: !key.startsWith("ip:"), error: null }));
    const deps = makeDeps({ checkOrderExists, checkRate });

    const res = await handleTelemetryIngest(req(VALID, { "cf-connecting-ip": "203.0.113.5" }), deps);
    expect(res.status).toBe(429);
    expect(checkRate).toHaveBeenCalledWith(expect.stringMatching(/^ip:[0-9a-f]{64}$/), 120);
    expect(checkOrderExists).not.toHaveBeenCalled();
  });

  it("devuelve 503 si falla la lectura de orders y 502 opaco sin error.message si falla el insert", async () => {
    const dbErrDeps = makeDeps({
      checkOrderExists: vi.fn(async () => ({ exists: false, error: { message: "connection refused" } })),
    });
    const res503 = await handleTelemetryIngest(req(), dbErrDeps);
    expect(res503.status).toBe(503);

    const insertErrDeps = makeDeps({
      insertTelemetry: vi.fn(async () => ({ error: { message: "internal pg constraint detail" } })),
    });
    const res502 = await handleTelemetryIngest(req(), insertErrDeps);
    expect(res502.status).toBe(502);
    const body = await res502.json();
    expect(body).toEqual({ error: "TELEMETRY_WRITE_FAILED" });
    expect(JSON.stringify(body)).not.toContain("constraint detail");
  });

  it("devuelve 413 si el cuerpo excede el límite", async () => {
    const deps = makeDeps();
    const res = await handleTelemetryIngest(req("x".repeat(5_000)), deps);
    expect(res.status).toBe(413);
  });

  it("sin cabecera IP aplica rate limit fail-closed en bucket ip:unknown antes de consultar orders", async () => {
    const checkOrderExists = vi.fn(async () => ({ exists: true, error: null }));
    const checkRate = vi.fn(async (key: string) => ({ allowed: key !== "ip:unknown", error: null }));
    const deps = makeDeps({ checkOrderExists, checkRate });

    const res = await handleTelemetryIngest(req(), deps);
    expect(res.status).toBe(429);
    expect(checkRate).toHaveBeenCalledWith("ip:unknown", expect.any(Number));
    expect(checkOrderExists).not.toHaveBeenCalled();
  });

  it("captura excepciones de red en dependencias devolviendo 503 con CORS y acepta happy path 200", async () => {
    const throwingDeps = makeDeps({
      checkOrderExists: vi.fn(async () => {
        throw new Error("socket hang up");
      }),
    });
    const res503 = await handleTelemetryIngest(req(VALID, { Origin: "https://flota.example.com" }), throwingDeps);
    expect(res503.status).toBe(503);
    expect(res503.headers.get("Access-Control-Allow-Origin")).toBe("https://flota.example.com");

    const okDeps = makeDeps();
    const res200 = await handleTelemetryIngest(req(VALID, { Origin: "https://flota.example.com", "cf-connecting-ip": "198.51.100.1" }), okDeps);
    expect(res200.status).toBe(200);
    expect(await res200.json()).toEqual({ success: true });
  });

  it("cubre OPTIONS, 405, JSON inválido, demoTruckId y rate limit por camión", async () => {
    const deps = makeDeps();
    const opt = await handleTelemetryIngest(new Request("https://api.test/telemetry-ingest", { method: "OPTIONS", headers: { Origin: "https://flota.example.com" } }), deps);
    expect(opt.status).toBe(204);

    const getRes = await handleTelemetryIngest(new Request("https://api.test/telemetry-ingest", { method: "GET" }), deps);
    expect(getRes.status).toBe(405);

    const badJson = await handleTelemetryIngest(req("{roto"), deps);
    expect(badJson.status).toBe(400);

    const demo = await handleTelemetryIngest(req(JSON.stringify({ truck_id: "demo-truck-1", location: { lat: 40, lon: -3 } })), deps);
    expect(demo.status).toBe(200);
    expect(deps.checkOrderExists).not.toHaveBeenCalled();

    const truckLimited = makeDeps({
      checkRate: vi.fn(async (key: string) => ({ allowed: key.startsWith("ip:"), error: null })),
    });
    const res429 = await handleTelemetryIngest(req(), truckLimited);
    expect(res429.status).toBe(429);
    expect(res429.headers.get("Retry-After")).toBe("60");
  });

  it("rechaza timestamps futuros o demasiado antiguos fuera de la ventana de ±5 min", async () => {
    const deps = makeDeps();
    const future = JSON.stringify({
      truck_id: ORDER_ID,
      location: { lat: 39.86, lon: -4.02 },
      timestamp: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    expect((await handleTelemetryIngest(req(future), deps)).status).toBe(400);

    const past = JSON.stringify({
      truck_id: ORDER_ID,
      location: { lat: 39.86, lon: -4.02 },
      timestamp: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    expect((await handleTelemetryIngest(req(past), deps)).status).toBe(400);
    expect(deps.insertTelemetry).not.toHaveBeenCalled();
  });

  it("falla cerrado con 503 si requireIpSalt es true y falta ipSalt, y usa deps.now() para timestamp por defecto", async () => {
    const noSalt = makeDeps({ requireIpSalt: true, ipSalt: "   " });
    const res503 = await handleTelemetryIngest(req(), noSalt);
    expect(res503.status).toBe(503);
    expect(noSalt.checkRate).not.toHaveBeenCalled();
    expect(noSalt.insertTelemetry).not.toHaveBeenCalled();

    const fixedNow = Date.parse("2026-12-28T15:30:00.000Z");
    const withNow = makeDeps({ requireIpSalt: true, ipSalt: "prod-salt", now: () => fixedNow });
    const res200 = await handleTelemetryIngest(req(), withNow);
    expect(res200.status).toBe(200);
    expect(withNow.insertTelemetry).toHaveBeenCalledWith(expect.objectContaining({
      timestamp: "2026-12-28T15:30:00.000Z",
    }));
  });
});
