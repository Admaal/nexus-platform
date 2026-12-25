import { describe, expect, it, vi } from "vitest";
import { createOtlpFlush, otlpConfig } from "./otel.ts";

describe("createOtlpFlush", () => {
  it("ejecuta forceFlush y no registra error cuando tiene éxito", async () => {
    const forceFlush = vi.fn(async () => undefined);
    const log = vi.fn();
    const flush = createOtlpFlush({ forceFlush }, log, 50);

    await flush();

    expect(forceFlush).toHaveBeenCalledOnce();
    expect(log).not.toHaveBeenCalled();
  });

  it("captura errores de exportación y los registra sin lanzar", async () => {
    const forceFlush = vi.fn(async () => {
      throw new Error("collector down");
    });
    const log = vi.fn();
    const flush = createOtlpFlush({ forceFlush }, log, 50);

    await expect(flush()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("otel.export", { error: "collector down" });
  });

  it("aborta por timeout si forceFlush se cuelga y registra timeout", async () => {
    vi.useFakeTimers();
    try {
      const forceFlush = vi.fn(() => new Promise<void>(() => undefined));
      const log = vi.fn();
      const flush = createOtlpFlush({ forceFlush }, log, 100);

      const pending = flush();
      await vi.advanceTimersByTimeAsync(100);
      await pending;

      expect(log).toHaveBeenCalledWith("otel.export", { error: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("no genera unhandledrejection si forceFlush rechaza después de vencer el timeout", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectLater!: (err: Error) => void;
      const forceFlush = vi.fn(() => new Promise<void>((_res, rej) => { rejectLater = rej; }));
      const log = vi.fn();
      const flush = createOtlpFlush({ forceFlush }, log, 50);

      const pending = flush();
      await vi.advanceTimersByTimeAsync(50);
      await pending;

      rejectLater(new Error("late backend failure"));
      await Promise.resolve();
      await Promise.resolve();

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      vi.useRealTimers();
    }
  });

  it("otlpConfig rechaza LANGFUSE_BASE_URL no-HTTPS y createOtlpFlush redacta credenciales en error.message", async () => {
    expect(
      otlpConfig((k) => ({
        LANGFUSE_PUBLIC_KEY: "pk-lf-1",
        LANGFUSE_SECRET_KEY: "sk-lf-2",
        LANGFUSE_BASE_URL: "http://insecure.example.com",
      }[k])),
    ).toBeNull();

    const forceFlush = vi.fn(async () => {
      throw new Error("401 Authorization: Basic cGstbGY6c2stbGY=");
    });
    const log = vi.fn();
    await createOtlpFlush({ forceFlush }, log, 50)();
    expect(log).toHaveBeenCalledWith("otel.export", { error: "401 Authorization: Basic [redacted]" });
  });
});
