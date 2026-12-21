import { describe, expect, it, vi } from "vitest";
import { createOtlpFlush } from "./otel.ts";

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
});
