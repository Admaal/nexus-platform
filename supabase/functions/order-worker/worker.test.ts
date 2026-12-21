import { describe, expect, it, vi } from "vitest";
import { createMailer } from "./adapters.ts";
import { StepError } from "./errors.ts";
import { drainQueueBatch, handleQueueMessage, type QueueMessage, type WorkerDeps } from "./worker.ts";

const ORDER_ID = "11111111-2222-4333-8444-555555555555";
const msg = (overrides: Partial<QueueMessage> = {}): QueueMessage => ({
  msg_id: 1,
  read_ct: 1,
  payload: {
    event_id: "e1",
    type: "order.created",
    order_id: ORDER_ID,
    correlation_id: "c1",
  },
  ...overrides,
});

function makeDeps(overrides: Partial<WorkerDeps> = {}): WorkerDeps {
  return {
    maxAttempts: 5,
    processOrder: vi.fn(async () => undefined),
    processRefund: vi.fn(async () => undefined),
    ack: vi.fn(async () => ({ error: null })),
    retry: vi.fn(async () => ({ error: null })),
    deadLetter: vi.fn(async () => ({ error: null })),
    log: vi.fn(),
    ...overrides,
  };
}

describe("order-worker/worker", () => {
  it("no contabiliza ack ni oculta el fallo si worker_ack_event o worker_dead_letter devuelven error", async () => {
    const depsAckErr = makeDeps({
      ack: vi.fn(async () => ({ error: { message: "db down" } })),
    });
    expect(await handleQueueMessage(msg(), depsAckErr)).toBe("failed");
    expect(depsAckErr.log).toHaveBeenCalledWith("error", "queue.ack_failed", expect.objectContaining({ msg_id: 1 }));

    const depsDlqErr = makeDeps({
      processOrder: vi.fn(async () => {
        throw new StepError("boom", "permanent");
      }),
      deadLetter: vi.fn(async () => ({ error: { message: "dlq down" } })),
    });
    expect(await handleQueueMessage(msg(), depsDlqErr)).toBe("failed");
    expect(depsDlqErr.log).toHaveBeenCalledWith("error", "queue.dead_letter_failed", expect.objectContaining({ msg_id: 1 }));
  });

  it("detiene el lote al agotar TIME_BUDGET_MS y libera mensajes restantes con delay 0", async () => {
    let clock = 0;
    const retry = vi.fn(async () => ({ error: null }));
    const processOrder = vi.fn(async () => {
      clock += 60_000;
    });
    const deps = makeDeps({ processOrder, retry });

    const totals = await drainQueueBatch([msg({ msg_id: 10 }), msg({ msg_id: 11 }), msg({ msg_id: 12 })], deps, {
      startedAt: 0,
      timeBudgetMs: 50_000,
      now: () => clock,
    });

    expect(processOrder).toHaveBeenCalledTimes(1);
    expect(totals).toEqual({ ack: 1, retry: 0, "dead-letter": 0, released: 2, failed: 0 });
    expect(retry).toHaveBeenCalledWith(11, 0);
    expect(retry).toHaveBeenCalledWith(12, 0);
  });

  it("un tipo de evento desconocido pasa a DLQ permanente sin llamar a processOrder", async () => {
    const processOrder = vi.fn(async () => undefined);
    const deadLetter = vi.fn(async () => ({ error: null }));
    const deps = makeDeps({ processOrder, deadLetter });

    const res = await handleQueueMessage(
      msg({ payload: { event_id: "e1", type: "unknown.event", order_id: ORDER_ID, correlation_id: "c1" } }),
      deps,
    );

    expect(res).toBe("dead-letter");
    expect(processOrder).not.toHaveBeenCalled();
    expect(deadLetter).toHaveBeenCalledWith(1, expect.anything(), "PERMANENT_ERROR", expect.stringContaining("unknown.event"));
  });

  it("createMailer pasa AbortSignal a fetch de Brevo y clasifica abort/timeout como transient", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException("The operation timed out", "TimeoutError");
    });

    const mailer = createMailer((k) => ({
      EMAIL_PROVIDER: "brevo",
      BREVO_API_KEY: "test-key",
      SENDER_EMAIL: "noreply@example.test",
    }[k]));

    await expect(mailer.send("a@b.com", "hola", "<p>ok</p>")).rejects.toMatchObject({
      name: "StepError",
      errorClass: "transient",
    });
    fetchSpy.mockRestore();
  });
});
