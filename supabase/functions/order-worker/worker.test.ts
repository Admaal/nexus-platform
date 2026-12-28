import { describe, expect, it, vi } from "vitest";
import { createMailer } from "./adapters.ts";
import { StepError } from "./errors.ts";
import { buildWorkerResponse, drainQueueBatch, handleQueueMessage, hasReadBudget, type QueueMessage, resolveRefundExecution, type WorkerDeps } from "./worker.ts";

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

  it("un payload nulo/corrupto no lanza fuera de try y pasa a DLQ con mensaje seguro", async () => {
    const deadLetter = vi.fn(async () => ({ error: null }));
    const deps = makeDeps({ deadLetter });

    const res = await handleQueueMessage({ msg_id: 99, read_ct: 1, payload: null as unknown as QueueMessage["payload"] }, deps);
    expect(res).toBe("dead-letter");
    expect(deadLetter).toHaveBeenCalledWith(99, expect.any(Object), "PERMANENT_ERROR", expect.any(String));
  });

  it("sanitiza el error enviado a worker_dead_letter para no filtrar detalles internos/Brevo al cliente", async () => {
    const deadLetter = vi.fn<WorkerDeps["deadLetter"]>(async () => ({ error: null }));
    const deps = makeDeps({
      processOrder: vi.fn(async () => {
        throw new StepError("Brevo: HTTP 401 {\"message\":\"Key xkeysib-secret123456 invalid\"}", "permanent");
      }),
      deadLetter,
    });

    const res = await handleQueueMessage(msg(), deps);
    expect(res).toBe("dead-letter");
    const dlqErrorText = String(deadLetter.mock.calls[0]?.[3] ?? "");
    expect(dlqErrorText).not.toContain("xkeysib-secret123456");
    expect(dlqErrorText).not.toContain("{\"message\"");
  });

  it("reintenta errores transitorios con backoff exponencial y procesa refund.requested", async () => {
    const retry = vi.fn(async () => ({ error: null }));
    const depsRetry = makeDeps({
      processOrder: vi.fn(async () => {
        throw new StepError("timeout temporal", "transient");
      }),
      retry,
    });
    expect(await handleQueueMessage(msg({ read_ct: 2 }), depsRetry)).toBe("retry");
    expect(retry).toHaveBeenCalledWith(1, 10);

    const processRefund = vi.fn(async () => undefined);
    const depsRefund = makeDeps({ processRefund });
    const refundMsg = msg({
      payload: {
        event_id: "e2",
        type: "refund.requested",
        order_id: ORDER_ID,
        refund_id: "22222222-2222-4333-8444-555555555555",
        correlation_id: "c2",
      },
    });
    expect(await handleQueueMessage(refundMsg, depsRefund)).toBe("ack");
    expect(processRefund).toHaveBeenCalledOnce();
  });

  it("hasReadBudget deja margen de seguridad y refund.requested exige refund_id; resolveRefundExecution falla cerrado", async () => {
    expect(hasReadBudget({ startedAt: 0, timeBudgetMs: 50_000, safetyMarginMs: 15_000, now: 34_999 })).toBe(true);
    expect(hasReadBudget({ startedAt: 0, timeBudgetMs: 50_000, safetyMarginMs: 15_000, now: 35_000 })).toBe(false);

    const deadLetter = vi.fn(async () => ({ error: null }));
    const processRefund = vi.fn(async () => undefined);
    const missingRefundId = msg({
      payload: { event_id: "e3", type: "refund.requested", order_id: ORDER_ID, correlation_id: "c3" },
    });
    expect(await handleQueueMessage(missingRefundId, makeDeps({ processRefund, deadLetter }))).toBe("dead-letter");
    expect(processRefund).not.toHaveBeenCalled();

    expect(() => resolveRefundExecution("stripe", false)).toThrow(StepError);
    expect(resolveRefundExecution("stripe", true)).toBe("stripe");
    expect(resolveRefundExecution("fake", false)).toBe("fake");
    expect(() => resolveRefundExecution("misconfigured", true)).toThrow(StepError);
  });

  it("createMailer recorta espacios en credenciales Brevo y no filtra emails del cuerpo de error 4xx", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "invalid_parameter", message: "Bad recipient cliente@privado.example" }), { status: 400 }),
    );
    try {
      const mailer = createMailer((k) => ({
        EMAIL_PROVIDER: "brevo",
        BREVO_API_KEY: "  xkeysib-test-123  ",
        SENDER_EMAIL: "  noreply@example.test \n",
      }[k]));
      const err = await mailer.send("cliente@privado.example", "hola", "<p>ok</p>").then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(StepError);
      expect((err as StepError).message).not.toContain("cliente@privado.example");
      expect((err as StepError).message).toContain("invalid_parameter");
      const [, init] = fetchSpy.mock.calls[0] ?? [];
      expect((init?.headers as Record<string, string>)["api-key"]).toBe("xkeysib-test-123");
      expect(JSON.parse(String(init?.body)).sender.email).toBe("noreply@example.test");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("buildWorkerResponse devuelve 502 con success:false si totals.failed > 0 y redacta secretos en queue.release_failed", async () => {
    const failRes = buildWorkerResponse({ ack: 1, retry: 0, "dead-letter": 0, released: 0, failed: 1 }, 0);
    expect(failRes.status).toBe(502);
    expect(await failRes.json()).toEqual({ success: false, ack: 1, retry: 0, "dead-letter": 0, released: 0, failed: 1, purged: 0 });

    const okRes = buildWorkerResponse({ ack: 2, retry: 0, "dead-letter": 0, released: 0, failed: 0 }, 3);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ success: true, ack: 2, retry: 0, "dead-letter": 0, released: 0, failed: 0, purged: 3 });

    const log = vi.fn();
    const deps = makeDeps({
      log,
      retry: vi.fn(async () => ({ error: { message: "failed with sb_secret_1234567890abcd" } })),
    });
    await drainQueueBatch([msg({ msg_id: 21 })], deps, { startedAt: 0, timeBudgetMs: 10, now: () => 20 });
    expect(log).toHaveBeenCalledWith("error", "queue.release_failed", {
      msg_id: 21,
      error: "failed with [redacted]",
    });
  });
});
