import { describe, expect, it, vi } from "vitest";
import { MAX_PURGE_ATTEMPTS, purgeInvoiceBatch, type InvoicePurgeDeps, type PurgeQueueRow } from "./purge.ts";

function makeDeps(rows: PurgeQueueRow[], overrides: Partial<InvoicePurgeDeps> = {}): InvoicePurgeDeps {
  return {
    batchSize: 50,
    maxAttempts: MAX_PURGE_ATTEMPTS,
    now: () => Date.parse("2026-12-28T12:00:00.000Z"),
    readDue: vi.fn(async () => ({ data: rows, error: null })),
    removeStorage: vi.fn(async () => ({ error: null })),
    deleteQueued: vi.fn(async () => ({ error: null })),
    scheduleRetry: vi.fn(async () => ({ error: null })),
    log: vi.fn(),
    ...overrides,
  };
}

describe("order-worker/purge", () => {
  it("lee rutas vencidas con intentos disponibles, borra de Storage y limpia la cola", async () => {
    const rows: PurgeQueueRow[] = [
      { path: "u1/o1.pdf", attempts: 0 },
      { path: "u1/o2.pdf", attempts: 2 },
    ];
    const deps = makeDeps(rows);

    const purged = await purgeInvoiceBatch(deps);

    expect(purged).toBe(2);
    expect(deps.readDue).toHaveBeenCalledWith("2026-12-28T12:00:00.000Z", MAX_PURGE_ATTEMPTS, 50);
    expect(deps.removeStorage).toHaveBeenCalledWith(["u1/o1.pdf", "u1/o2.pdf"]);
    expect(deps.deleteQueued).toHaveBeenCalledWith(["u1/o1.pdf", "u1/o2.pdf"]);
    expect(deps.scheduleRetry).not.toHaveBeenCalled();
  });

  it("cuando falla Storage, incrementa attempts y retrasa next_retry_at con backoff exponencial sin borrar la cola", async () => {
    const rows: PurgeQueueRow[] = [
      { path: "u1/o1.pdf", attempts: 0 },
      { path: "u1/o2.pdf", attempts: 2 },
    ];
    const deps = makeDeps(rows, {
      removeStorage: vi.fn(async () => ({ error: { message: "storage 503" } })),
    });

    const purged = await purgeInvoiceBatch(deps);

    expect(purged).toBe(0);
    expect(deps.deleteQueued).not.toHaveBeenCalled();
    expect(deps.scheduleRetry).toHaveBeenCalledWith([
      { path: "u1/o1.pdf", attempts: 1, nextRetryAt: "2026-12-28T12:01:00.000Z" },
      { path: "u1/o2.pdf", attempts: 3, nextRetryAt: "2026-12-28T12:04:00.000Z" },
    ]);
    expect(deps.log).toHaveBeenCalledWith("warn", "purge.remove_failed", expect.objectContaining({ count: 2 }));
  });
});
