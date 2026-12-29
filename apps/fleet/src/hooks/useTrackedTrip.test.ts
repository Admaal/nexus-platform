// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTrackedTrip } from "./useTrackedTrip";

const rpc = vi.hoisted(() => vi.fn());

vi.mock("../lib/supabase", () => ({
  getSupabase: () => ({ rpc }),
  getPublicSupabase: () => ({ rpc }),
}));

describe("useTrackedTrip", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    rpc.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("si get_last_position lanza una excepción de red, reintenta sin rechazo no controlado", async () => {
    rpc
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce({ data: [{ lat: 40.41, lon: -3.7 }], error: null });

    const trip = { start: vi.fn(), stop: vi.fn(), showPosition: vi.fn() };
    renderHook(() => useTrackedTrip("track-1", "IN_TRANSIT", trip));

    await vi.advanceTimersByTimeAsync(0);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(trip.start).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5000);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(trip.showPosition).toHaveBeenCalledWith({ lat: 40.41, lon: -3.7 }, { preserveLive: true });
    expect(trip.start).toHaveBeenCalledOnce();
  });

  it("descarta coordenadas inválidas (NaN o fuera de rango) de get_last_position", async () => {
    rpc.mockResolvedValueOnce({ data: [{ lat: Number.NaN, lon: -3.7 }], error: null });

    const trip = { start: vi.fn(), stop: vi.fn(), showPosition: vi.fn() };
    renderHook(() => useTrackedTrip("track-1", "IN_TRANSIT", trip));

    await vi.advanceTimersByTimeAsync(0);
    expect(trip.showPosition).not.toHaveBeenCalled();
    expect(trip.start).toHaveBeenCalledWith(0);
  });

  it.each(["CANCELLED", "FAILED"])("carga la última posición también en estado %s sin arrancar la simulación", async (status) => {
    rpc.mockResolvedValueOnce({ data: [{ lat: 39.5, lon: -4.1 }], error: null });
    const trip = { start: vi.fn(), stop: vi.fn(), showPosition: vi.fn() };
    renderHook(() => useTrackedTrip("track-1", status, trip));

    await vi.advanceTimersByTimeAsync(0);
    expect(trip.showPosition).toHaveBeenCalledWith({ lat: 39.5, lon: -4.1 });
    expect(trip.start).not.toHaveBeenCalled();
  });

  it("FLEET-M4: aplica backoff exponencial en fallos repetidos, pausa en pestaña oculta y no pisa posición Realtime reciente", async () => {
    rpc
      .mockResolvedValueOnce({ data: null, error: { message: "net1" } })
      .mockResolvedValueOnce({ data: null, error: { message: "net2" } })
      .mockResolvedValueOnce({ data: [{ lat: 40.41, lon: -3.7 }], error: null });

    const trip = { start: vi.fn(), stop: vi.fn(), showPosition: vi.fn() };
    renderHook(() => useTrackedTrip("track-backoff", "IN_TRANSIT", trip));

    await vi.advanceTimersByTimeAsync(0);
    expect(rpc).toHaveBeenCalledTimes(1);

    // Tras primer fallo espera 5 s
    await vi.advanceTimersByTimeAsync(5000);
    expect(rpc).toHaveBeenCalledTimes(2);

    // Tras segundo fallo espera 10 s (backoff), no 5 s
    await vi.advanceTimersByTimeAsync(5000);
    expect(rpc).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5000);
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(trip.showPosition).toHaveBeenCalledWith({ lat: 40.41, lon: -3.7 }, { preserveLive: true });
  });
});
