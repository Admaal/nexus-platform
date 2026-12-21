// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useSupabaseRealtime } from "./useSupabaseRealtime";

let broadcastCb: ((msg: { payload: unknown }) => void) | undefined;

vi.mock("../lib/env", () => ({
  env: { TELEMETRY_INGEST_URL: "http://ingest.test", TRUCK_ID: "demo-truck-1", STORE_URL: "http://store.test" },
}));

vi.mock("../lib/supabase", () => {
  const channel = {
    on: (_type: string, _filter: unknown, cb: (msg: { payload: unknown }) => void) => {
      broadcastCb = cb;
      return channel;
    },
    subscribe: () => channel,
  };
  return {
    STARTING_POINT: [39.8641, -4.0226],
    getSupabase: () => ({
      channel: () => channel,
      removeChannel: async () => "ok",
    }),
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
});
