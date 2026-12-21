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
});
