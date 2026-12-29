// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRoutePoints } from "../lib/route";
import { useSimulation } from "./useSimulation";

vi.mock("../lib/env", () => ({
  env: { TELEMETRY_INGEST_URL: "http://ingest.test", TRUCK_ID: "demo-truck-1" },
}));

const route = getRoutePoints();
let sentAt: number[] = [];
let sent: [number, number][] = [];
let respond: () => Response;

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function setup() {
  const addLog = vi.fn();
  return renderHook(() => useSimulation(addLog, null));
}

beforeEach(() => {
  vi.useFakeTimers();
  sentAt = [];
  sent = [];
  respond = () => new Response("{}", { status: 200 });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { location } = JSON.parse(String(init.body)) as { location: { lat: number; lon: number } };
    sentAt.push(Date.now());
    sent.push([location.lat, location.lon]);
    return respond();
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useSimulation: un solo bucle de envío", () => {
  it("AC-01: pausar y reanudar antes de 2 s no duplica el bucle", async () => {
    const { result } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(500);
    act(() => void result.current.toggleSimulation()); // pausa
    await advance(500);
    act(() => void result.current.toggleSimulation()); // reanuda
    await advance(19_000);

    expect(sent.length).toBe(11); // t = 0, 2, 4 … 20 s
    const gaps = sentAt.slice(1).map((t, i) => t - (sentAt[i] ?? 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(2000);
  });

  it("AC-03: al reanudar sigue por el punto siguiente sin repetir el enviado", async () => {
    const { result } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(2500);
    act(() => void result.current.toggleSimulation());
    await advance(5000);
    act(() => void result.current.toggleSimulation());
    await advance(2000);

    expect(sent).toEqual(route.slice(0, sent.length));
    expect(sent.length).toBeGreaterThan(2);
  });

  it.each([
    ["pausar", (r: ReturnType<typeof useSimulation>) => r.toggleSimulation()],
    ["resetear", (r: ReturnType<typeof useSimulation>) => r.stopSimulation()],
  ])("AC-02: %s corta los envíos", async (_label, stop) => {
    const { result } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(500);
    act(() => void stop(result.current));
    await advance(10_000);

    expect(sent.length).toBe(1);
  });

  it("AC-02: desmontar corta los envíos", async () => {
    const { result, unmount } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(500);
    unmount();
    await advance(10_000);

    expect(sent.length).toBe(1);
  });

  it("AC-02: desmontar cancela los reintentos pendientes", async () => {
    respond = () => new Response("error", { status: 503 });
    const { result, unmount } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(500);
    unmount();
    await advance(10_000);

    expect(sent.length).toBe(1);
  });

  it("AC-01: tras reintentar, el punto siguiente también espera 2 s", async () => {
    let failures = 2;
    respond = () => new Response("{}", { status: failures-- > 0 ? 503 : 200 });
    const { result } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(8000);

    expect(sent.slice(0, 4)).toEqual([route[0], route[0], route[0], route[1]]);
    expect((sentAt[3] ?? 0) - (sentAt[2] ?? 0)).toBeGreaterThanOrEqual(2000);
  });

  it("AC-03: un punto que no llegó a aceptarse se reenvía al reanudar, aunque sea el último", async () => {
    respond = () => new Response("error", { status: 503 });
    const { result } = setup();
    act(() => void result.current.startSimulation(route.length - 1));
    await advance(500);
    act(() => void result.current.toggleSimulation()); // pausa mientras reintenta
    await advance(5000);
    respond = () => new Response("{}", { status: 200 });
    act(() => void result.current.toggleSimulation());
    await advance(5000);

    expect(sent).toEqual([route.at(-1), route.at(-1)]);
    expect(result.current.isFinished).toBe(true);
  });

  it("AC-03: pausar y reanudar con un envío en vuelo no lo repite", async () => {
    let accept = () => {};
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const { location } = JSON.parse(String(init.body)) as { location: { lat: number; lon: number } };
      sent.push([location.lat, location.lon]);
      return new Promise<Response>((resolve) => {
        accept = () => resolve(new Response("{}", { status: 200 }));
      });
    });
    const { result } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(100);
    act(() => void result.current.toggleSimulation()); // pausa
    act(() => void result.current.toggleSimulation()); // reanuda sin respuesta aún
    await advance(5000);
    expect(sent).toEqual([route[0]]);

    await act(async () => accept());
    await advance(100);
    expect(sent).toEqual([route[0], route[1]]);
  });

  /** El primer envío no responde nunca (salvo que lo aborten); los siguientes sí. */
  function hangFirstRequest() {
    let hung = false;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const { location } = JSON.parse(String(init.body)) as { location: { lat: number; lon: number } };
      sent.push([location.lat, location.lon]);
      if (hung) return Promise.resolve(new Response("{}", { status: 200 }));
      hung = true;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("abortada")));
      });
    });
  }

  it("un envío sin respuesta en 10 s cuenta como fallo y se reintenta", async () => {
    hangFirstRequest();
    const { result } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(9000);
    expect(sent).toEqual([route[0]]);

    await advance(3000);
    expect(sent.slice(0, 2)).toEqual([route[0], route[0]]);
  });

  it.each([
    ["reanudar", (r: ReturnType<typeof useSimulation>) => r.toggleSimulation()],
    ["resetear", (r: ReturnType<typeof useSimulation>) => r.stopSimulation()],
  ])("con un envío colgado, %s no deja el viaje parado", async (_label, action) => {
    hangFirstRequest();
    const { result } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(100);
    act(() => void result.current.toggleSimulation()); // pausa
    act(() => void action(result.current));
    if (!result.current.isSimulating) act(() => void result.current.toggleSimulation());
    await advance(11_000);

    expect(sent.slice(0, 2)).toEqual([route[0], route[0]]);
  });

  it("AC-10: puede empezar en un punto de la ruta que no sea el primero", async () => {
    const { result } = setup();
    act(() => void result.current.startSimulation(10));
    await advance(100);

    expect(sent).toEqual([route[10]]);
  });

  it("al enviar el último punto termina y deja de enviar", async () => {
    const { result } = setup();
    act(() => void result.current.startSimulation(route.length - 2));
    await advance(10_000);

    expect(sent).toEqual(route.slice(-2));
    expect(result.current.isFinished).toBe(true);
    expect(result.current.isSimulating).toBe(false);
  });

  it("no reintenta errores permanentes HTTP 404, detiene la simulación y no dice falsamente 3 intentos", async () => {
    respond = () => new Response("Not Found", { status: 404 });
    const addLog = vi.fn();
    const { result } = renderHook(() => useSimulation(addLog, null));
    act(() => void result.current.startSimulation(0));
    await advance(5000);

    expect(sent).toEqual([route[0]]);
    expect(result.current.isSimulating).toBe(false);
    expect(addLog).toHaveBeenCalledWith(expect.stringMatching(/HTTP 404/), "warning");
    expect(addLog).not.toHaveBeenCalledWith(expect.stringMatching(/tras 3 intentos/), expect.anything());
  });

  it("stopSimulation aborta inmediatamente una petición colgada en vuelo", async () => {
    let aborted = false;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const { location } = JSON.parse(String(init.body)) as { location: { lat: number; lon: number } };
      sent.push([location.lat, location.lon]);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const { result } = setup();
    act(() => void result.current.toggleSimulation());
    await advance(100);
    expect(aborted).toBe(false);

    act(() => void result.current.stopSimulation());
    expect(aborted).toBe(true);
  });

  it("cambia de trackingId aborta el viaje previo y reinicia el índice", async () => {
    const addLog = vi.fn();
    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) => useSimulation(addLog, id),
      { initialProps: { id: "truck-a" as string | null } },
    );

    act(() => void result.current.toggleSimulation());
    await advance(2500);
    expect(result.current.isSimulating).toBe(true);
    expect(result.current.hasStarted).toBe(true);

    rerender({ id: "truck-b" });
    await advance(5000);
    expect(result.current.isSimulating).toBe(false);
    expect(result.current.resumeIndex).toBe(0);
    expect(result.current.hasStarted).toBe(false);
  });

  it("mantiene hasStarted=true al pausar en el punto 0 y solo lo reinicia con stopSimulation", async () => {
    respond = () => new Response("error", { status: 503 });
    const { result } = setup();

    act(() => void result.current.toggleSimulation());
    await advance(100);
    act(() => void result.current.toggleSimulation()); // pausa mientras el punto 0 reintenta

    expect(result.current.isSimulating).toBe(false);
    expect(result.current.resumeIndex).toBe(0);
    expect(result.current.hasStarted).toBe(true);

    act(() => void result.current.stopSimulation());
    expect(result.current.hasStarted).toBe(false);
  });

  it("FLEET-A2: si el último punto agota los 3 reintentos, NO marca isFinished y conserva el punto pendiente", async () => {
    respond = () => new Response("error", { status: 503 });
    const { result } = setup();
    const lastIndex = route.length - 1;

    act(() => void result.current.startSimulation(lastIndex));
    await advance(10_000);

    expect(result.current.isFinished).toBe(false);
    expect(result.current.isSimulating).toBe(false);
    expect(result.current.resumeIndex).toBe(lastIndex);
    expect(sent).toEqual([route[lastIndex], route[lastIndex], route[lastIndex]]);
  });

  it("FLEET-M1: en pause -> resume -> stop aborta también la petición previa en vuelo sin emitir falso error", async () => {
    let firstAborted = false;
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      const { location } = JSON.parse(String(init.body)) as { location: { lat: number; lon: number } };
      sent.push([location.lat, location.lon]);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          firstAborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const addLog = vi.fn();
    const { result } = renderHook(() => useSimulation(addLog, null));
    act(() => void result.current.toggleSimulation());
    await advance(100);
    act(() => void result.current.toggleSimulation()); // pause
    act(() => void result.current.toggleSimulation()); // resume (esperando sendingRef)
    act(() => void result.current.stopSimulation()); // stop

    expect(firstAborted).toBe(true);
    await advance(500);
    expect(addLog).not.toHaveBeenCalledWith(expect.stringMatching(/Error de red tras 3 intentos/), "warning");
  });

  it("FLEET-M2: respeta Retry-After en HTTP 429 en lugar de reintentar al segundo", async () => {
    let first = true;
    respond = () => {
      if (first) {
        first = false;
        return new Response("Too Many Requests", { status: 429, headers: { "Retry-After": "8" } });
      }
      return new Response("{}", { status: 200 });
    };
    const { result } = setup();

    act(() => void result.current.startSimulation(0));
    await advance(3000);
    expect(sent).toEqual([route[0]]);

    await advance(5500);
    expect(sent.slice(0, 2)).toEqual([route[0], route[0]]);
  });
});
