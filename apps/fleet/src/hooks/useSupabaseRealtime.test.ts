// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useSupabaseRealtime } from "./useSupabaseRealtime";

let broadcastCb: ((msg: { payload: unknown }) => void) | undefined;
let subscribeStatusCb: ((status: string, err?: Error) => void) | undefined;
const channelSpy = vi.hoisted(() => vi.fn());

vi.mock("../lib/env", () => ({
  env: { TELEMETRY_INGEST_URL: "http://ingest.test", TRUCK_ID: "demo-truck-1", STORE_URL: "http://store.test" },
}));

vi.mock("../lib/supabase", () => {
  const channel = {
    on: (_type: string, _filter: unknown, cb: (msg: { payload: unknown }) => void) => {
      broadcastCb = cb;
      return channel;
    },
    subscribe: (cb?: (status: string, err?: Error) => void) => {
      subscribeStatusCb = cb;
      return channel;
    },
  };
  const client = {
    channel: (...args: unknown[]) => {
      channelSpy(...args);
      return channel;
    },
    removeChannel: async () => "ok",
  };
  return {
    STARTING_POINT: [39.8641, -4.0226],
    getSupabase: () => client,
    getPublicSupabase: () => client,
  };
});

describe("useSupabaseRealtime", () => {
  it("showPosition limpia isDeviated al aplicar una posición guardada del servidor", () => {
    const addLog = vi.fn();
    const { result } = renderHook(() => useSupabaseRealtime(addLog, null));

    act(() => {
      broadcastCb?.({
        payload: {
          truck_id: "demo-truck-1",
          lat: 40.5,
          lon: -3.5,
          is_deviated: true,
        },
      });
    });
    expect(result.current.isDeviated).toBe(true);

    act(() => {
      result.current.showPosition({ lat: 37.23, lon: -3.63 });
    });
    expect(result.current.isDeviated).toBe(false);
    expect(result.current.truckPosition).toEqual([37.23, -3.63]);
  });

  it("registra errores de suscripción Realtime, limpia estado al cambiar trackingId y omite suscripción si enabled=false", () => {
    channelSpy.mockClear();
    const addLog = vi.fn();
    const { result, rerender } = renderHook(
      ({ id, enabled }: { id: string | null; enabled: boolean }) => useSupabaseRealtime(addLog, id, enabled),
      { initialProps: { id: "truck-a" as string | null, enabled: true } },
    );

    act(() => {
      subscribeStatusCb?.("CHANNEL_ERROR", new Error("ws closed"));
    });
    expect(addLog).toHaveBeenCalledWith(expect.stringMatching(/tiempo real|Realtime/i), "warning");

    act(() => {
      broadcastCb?.({ payload: { truck_id: "truck-a", lat: 40.1, lon: -3.7, is_deviated: true } });
    });
    expect(result.current.lastPosition).not.toBeNull();

    rerender({ id: "truck-b", enabled: true });
    expect(result.current.lastPosition).toBeNull();
    expect(result.current.isDeviated).toBe(false);

    channelSpy.mockClear();
    rerender({ id: null, enabled: false });
    expect(channelSpy).not.toHaveBeenCalled();
  });

  it("FLEET-M4: expone connectionState y respeta preserveLive en showPosition sin sobrescribir posición en vivo", () => {
    const addLog = vi.fn();
    const { result } = renderHook(() => useSupabaseRealtime(addLog, "truck-live"));

    act(() => {
      subscribeStatusCb?.("SUBSCRIBED");
    });
    expect(result.current.connectionState).toBe("connected");

    act(() => {
      broadcastCb?.({ payload: { truck_id: "truck-live", lat: 38.0, lon: -3.9, is_deviated: false } });
    });
    expect(result.current.truckPosition).toEqual([38.0, -3.9]);

    // Una lectura retrasada con preserveLive no debe retroceder el marcador.
    act(() => {
      result.current.showPosition({ lat: 39.8, lon: -4.0 }, { preserveLive: true });
    });
    expect(result.current.truckPosition).toEqual([38.0, -3.9]);

    act(() => {
      subscribeStatusCb?.("CHANNEL_ERROR", new Error("lost"));
    });
    expect(result.current.connectionState).toBe("error");
  });
});
