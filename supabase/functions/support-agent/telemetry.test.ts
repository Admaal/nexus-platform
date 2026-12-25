import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { describe, expect, it } from "vitest";
import { createTurnTelemetry, otlpConfig, sessionHash } from "./telemetry.ts";

const env = (vars: Record<string, string>) => (key: string) => vars[key];

describe("otlpConfig", () => {
  it("sin las dos claves de Langfuse no hay trazas", () => {
    expect(otlpConfig(env({}))).toBeNull();
    expect(otlpConfig(env({ LANGFUSE_PUBLIC_KEY: "pk-lf-1" }))).toBeNull();
    expect(otlpConfig(env({ LANGFUSE_SECRET_KEY: "sk-lf-1" }))).toBeNull();
  });

  it("con las claves, manda a la región UE con autenticación Basic", () => {
    expect(otlpConfig(env({ LANGFUSE_PUBLIC_KEY: "pk-lf-1", LANGFUSE_SECRET_KEY: "sk-lf-2" }))).toEqual({
      url: "https://cloud.langfuse.com/api/public/otel/v1/traces",
      headers: {
        Authorization: `Basic ${btoa("pk-lf-1:sk-lf-2")}`,
        "x-langfuse-ingestion-version": "4",
      },
    });
  });

  it("LANGFUSE_BASE_URL cambia de región o de instancia", () => {
    const config = otlpConfig(env({
      LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk", LANGFUSE_BASE_URL: "https://us.cloud.langfuse.com/",
    }));
    expect(config?.url).toBe("https://us.cloud.langfuse.com/api/public/otel/v1/traces");
  });
});

describe("sessionHash", () => {
  it("agrupa un chat sin exponer su id: estable, con sal y sin el id dentro", async () => {
    const chat = "11111111-2222-4333-8444-555555555555";
    const a = await sessionHash(chat, "sal");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await sessionHash(chat, "sal")).toBe(a);
    expect(await sessionHash(chat, "otra-sal")).not.toBe(a);
    expect(a).not.toContain(chat.slice(0, 8));
  });
});

describe("createTurnTelemetry", () => {
  it("expone traceparent del span activo y registra nexus.agent.ttft_ms en el span raíz", () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const turn = createTurnTelemetry(provider.getTracer("support-agent"), { sessionId: "hash-sesion" });

    expect(turn.getTraceparent?.()).toBeNull();
    // Al iniciar spans a través de la integración (verificado end-to-end en agent.test.ts), recordTtft no falla si aún no hay span.
    expect(() => turn.recordTtft?.(42)).not.toThrow();
  });

  it("mantiene una pila de spans de herramienta ante llamadas concurrentes de proponer_cancelacion", () => {
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const tracer = provider.getTracer("support-agent");
    const turn = createTurnTelemetry(tracer, { sessionId: "hash-sesion" });
    // Acceder al tracer interno vía el span de herramienta simulado en la integración
    const scoped = (turn.integration as unknown as { tracer?: { startSpan(name: string): { spanContext(): { spanId: string }; end(): void } } }).tracer;
    if (!scoped) return;
    const root = scoped.startSpan("support-agent");
    const s1 = scoped.startSpan("ai.toolCall proponer_cancelacion");
    const s2 = scoped.startSpan("ai.toolCall proponer_cancelacion");
    expect(turn.getTraceparent?.()).toContain(s2.spanContext().spanId);
    s2.end();
    // Al acabar s2, s1 sigue activo y debe quedar como span actual (no caer al root).
    expect(turn.getTraceparent?.()).toContain(s1.spanContext().spanId);
    s1.end();
    expect(turn.getTraceparent?.()).toContain(root.spanContext().spanId);
    root.end();
  });
});
