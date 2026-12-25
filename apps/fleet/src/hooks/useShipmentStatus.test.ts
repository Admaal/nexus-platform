// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShipmentStatus } from "./useShipmentStatus";

const rpc = vi.hoisted(() => vi.fn());

vi.mock("../lib/supabase", () => ({
  getSupabase: () => ({ rpc }),
  getPublicSupabase: () => ({ rpc }),
}));

describe("useShipmentStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    rpc.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("detiene el polling al alcanzar un estado terminal (DELIVERED o CANCELLED)", async () => {
    rpc
      .mockResolvedValueOnce({ data: [{ status: "IN_TRANSIT" }], error: null })
      .mockResolvedValueOnce({ data: [{ status: "DELIVERED" }], error: null });

    const { result } = renderHook(() => useShipmentStatus("track-1"));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe("IN_TRANSIT");
    expect(rpc).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(result.current.status).toBe("DELIVERED");
    expect(rpc).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("reinicia el estado a null al cambiar o limpiar el trackingId", async () => {
    rpc.mockResolvedValueOnce({ data: [{ status: "IN_TRANSIT" }], error: null });

    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) => useShipmentStatus(id),
      { initialProps: { id: "track-1" as string | null } },
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe("IN_TRANSIT");

    rerender({ id: null });
    expect(result.current.status).toBeNull();
    expect(result.current.kind).toBe("idle");
  });

  it("evita peticiones solapadas y absorbe rechazos de red sin romper el intervalo", async () => {
    let resolveSlow!: (value: { data: { status: string }[]; error: null }) => void;
    rpc
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSlow = resolve; }))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ data: [{ status: "IN_TRANSIT" }], error: null });

    const { result } = renderHook(() => useShipmentStatus("track-1"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    // Sigue esperando la primera llamada: no solapa la segunda.
    expect(rpc).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSlow({ data: [{ status: "PENDING" }], error: null });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe("PENDING");

    // El siguiente tick rechaza la promesa sin lanzar unhandled rejection.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(rpc).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(result.current.status).toBe("IN_TRANSIT");
  });

  it("aplica backoff exponencial ante fallos consecutivos y distingue not-found de error", async () => {
    rpc
      .mockResolvedValueOnce({ data: null, error: { message: "net" } })
      .mockResolvedValueOnce({ data: null, error: { message: "net" } })
      .mockResolvedValueOnce({ data: [], error: null });

    const { result } = renderHook(() => useShipmentStatus("track-backoff"));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.kind).toBe("error");
    expect(rpc).toHaveBeenCalledTimes(1);

    // Tras 1er fallo espera 10 s (no 5 s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(rpc).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(rpc).toHaveBeenCalledTimes(2);

    // Tras 2º fallo espera 20 s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(19_999);
    });
    expect(rpc).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(result.current.kind).toBe("not-found");
  });

  it("pausa el polling cuando la pestaña pasa a hidden y reanuda al volver a visible", async () => {
    rpc.mockResolvedValue({ data: [{ status: "IN_TRANSIT" }], error: null });
    renderHook(() => useShipmentStatus("track-vis"));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rpc).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(rpc).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
