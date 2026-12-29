// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import { getRoutePoints } from "./lib/route";

const TRACKING_ID = "cccccccc-0000-4000-8000-00000000000a";
const DELIVERED_TEXT = "¡Pedido Entregado con éxito!";
const CONFIRMING_TEXT = "Vehículo en destino. Confirmando entrega…";

// Lo que responde el servidor en cada test.
const server = vi.hoisted(() => ({
  status: "IN_TRANSIT" as string | null,
  lastPosition: null as { lat: number; lon: number } | null,
  positionFails: false,
  channelSpy: vi.fn(),
  rpcSpy: vi.fn(),
}));

vi.mock("./lib/env", () => ({
  env: { TELEMETRY_INGEST_URL: "http://ingest.test", TRUCK_ID: "demo-truck-1", STORE_URL: "http://store.test" },
}));

vi.mock("./lib/supabase", () => {
  const channel = { on: () => channel, subscribe: () => channel };
  const client = {
    channel: (...args: unknown[]) => {
      server.channelSpy(...args);
      return channel;
    },
    removeChannel: async () => "ok",
    rpc: async (name: string, params?: unknown) => {
      server.rpcSpy(name, params);
      if (name === "get_shipment") {
        return { data: server.status === null ? [] : [{ status: server.status }], error: null };
      }
      if (name === "get_last_position" && !server.positionFails) {
        return { data: server.lastPosition ? [server.lastPosition] : [], error: null };
      }
      return { data: null, error: { message: "fallo" } };
    },
  };
  return {
    STARTING_POINT: [39.8641, -4.0226],
    getSupabase: () => client,
    getPublicSupabase: () => client,
  };
});

vi.mock("./components/FleetMap", () => ({
  FleetMap: ({ truckPosition }: { truckPosition: [number, number] }) => (
    <div data-testid="map">{truckPosition.join(",")}</div>
  ),
}));

const route = getRoutePoints();
let sent: [number, number][] = [];

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const at = (index: number) => {
  const point = route[index];
  if (!point) throw new Error(`Índice de ruta fuera de rango: ${index}`);
  return { lat: point[0], lon: point[1] };
};

beforeEach(() => {
  vi.useFakeTimers();
  server.status = "IN_TRANSIT";
  server.lastPosition = null;
  server.positionFails = false;
  server.channelSpy.mockClear();
  server.rpcSpy.mockClear();
  sent = [];
  window.history.replaceState({}, "", `/?tracking_id=${TRACKING_ID}`);
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { location } = JSON.parse(String(init.body)) as { location: { lat: number; lon: number } };
    sent.push([location.lat, location.lon]);
    return new Response("{}", { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("seguimiento de un pedido", () => {
  it.each([
    ["PENDING", "PENDING"],
    ["desconocido", null],
  ])("AC-09: con el envío %s no envía nada", async (_label, status) => {
    server.status = status;
    render(<App />);
    await advance(20_000);

    expect(sent).toEqual([]);
  });

  it("AC-09: arranca solo cuando el envío pasa a IN_TRANSIT", async () => {
    server.status = "PENDING";
    render(<App />);
    await advance(10_000);
    server.status = "IN_TRANSIT";
    await advance(6000);

    expect(sent[0]).toEqual(route[0]);
  });

  it("AC-10: continúa desde la última posición guardada", async () => {
    server.lastPosition = at(10);
    render(<App />);
    await advance(1000);

    expect(sent).toEqual([route[11]]);
  });

  it("AC-11: sin posiciones empieza en Toledo", async () => {
    render(<App />);
    await advance(1000);

    expect(sent).toEqual([route[0]]);
  });

  it("si no puede leer la última posición no arranca desde Toledo y reintenta", async () => {
    server.positionFails = true;
    server.lastPosition = at(10);
    render(<App />);
    await advance(12_000);
    expect(sent).toEqual([]);

    server.positionFails = false;
    await advance(5000);
    expect(sent[0]).toEqual(route[11]);
  });

  it("AC-12: un envío entregado se muestra entregado, en su última posición y sin enviar", async () => {
    server.status = "DELIVERED";
    server.lastPosition = at(route.length - 1);
    render(<App />);
    await advance(10_000);

    expect(screen.getByText(DELIVERED_TEXT)).toBeTruthy();
    expect(screen.getByTestId("map").textContent).toBe(route.at(-1)?.join(","));
    expect(sent).toEqual([]);
  });

  it("AC-07, AC-08: acabar la ruta no es entregar; lo dice el servidor", async () => {
    server.lastPosition = at(route.length - 2);
    render(<App />);
    await advance(10_000);

    expect(sent).toEqual([route.at(-1)]);
    expect(screen.getByText(CONFIRMING_TEXT)).toBeTruthy();
    expect(screen.queryByText(DELIVERED_TEXT)).toBeNull();

    server.status = "DELIVERED";
    await advance(5000);
    expect(screen.getByText(DELIVERED_TEXT)).toBeTruthy();
  });

  it("AC-12: al entregarse, el marcador va a la última posición aunque no llegara en vivo", async () => {
    server.lastPosition = at(10);
    render(<App />);
    await advance(1000);
    server.status = "DELIVERED";
    server.lastPosition = at(route.length - 1);
    await advance(6000);

    expect(screen.getByTestId("map").textContent).toBe(route.at(-1)?.join(","));
  });

  it("deja de enviar cuando el envío pasa a entregado a mitad de viaje", async () => {
    render(<App />);
    await advance(4500);
    server.status = "DELIVERED";
    await advance(6000);
    const total = sent.length;
    await advance(10_000);

    expect(total).toBeGreaterThan(0);
    expect(sent.length).toBe(total);
  });

  it("expone landmark <main> y atributos accesibles en el menú de administrador (Escape cierra el cajón)", async () => {
    window.history.replaceState({}, "", "/");
    render(<App />);

    expect(screen.getByRole("main")).toBeTruthy();
    const toggle = screen.getByRole("button", { name: "Abrir menú" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("fleet-sidebar");

    await act(async () => {
      toggle.click();
    });
    expect(document.getElementById("fleet-sidebar")?.className).toContain("open");
    expect(screen.getByRole("main").hasAttribute("inert")).toBe(true);
    expect(screen.getByRole("log")).toBeTruthy();

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(document.getElementById("fleet-sidebar")?.className).not.toContain("open");
    expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);
  });

  it("FLEET-A1: tracking_id inválido muestra aviso y no abre Realtime, ni consulta get_shipment ni envía telemetría", async () => {
    window.history.replaceState({}, "", "/?tracking_id=no-es-un-uuid");
    render(<App />);
    await advance(10_000);

    expect(screen.getByText(/Enlace de seguimiento no válido/i)).toBeTruthy();
    expect(server.channelSpy).not.toHaveBeenCalled();
    expect(server.rpcSpy).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("FLEET-A1, FLEET-M7, FLEET-B1: tracking_id vacío no abre modo admin, role=alert vive en <p> y actualiza document.title", async () => {
    window.history.replaceState({}, "", "/?tracking_id=");
    render(<App />);
    await advance(1000);

    expect(screen.queryByRole("button", { name: "Abrir menú" })).toBeNull();
    const alert = screen.getByRole("alert");
    expect(alert.tagName).toBe("P");
    expect(document.title).toBe("Enlace no válido | Nexus Flota");
  });

  it("FLEET-A1, FLEET-B1: normaliza tracking_id en mayúsculas a minúsculas para Realtime/RPC y actualiza document.title", async () => {
    window.history.replaceState({}, "", `/?tracking_id=${TRACKING_ID.toUpperCase()}`);
    render(<App />);
    await advance(1000);

    expect(server.rpcSpy).toHaveBeenCalledWith("get_shipment", { p_tracking_id: TRACKING_ID });
    expect(server.channelSpy).toHaveBeenCalledWith(`telemetry:${TRACKING_ID}`, expect.anything());
    expect(document.title).toBe("Seguimiento #CCCCCCCC | Nexus Flota");
  });

  it("FLEET-M4: en estado terminal DELIVERED cierra el canal Realtime en modo cliente", async () => {
    server.status = "DELIVERED";
    server.lastPosition = at(route.length - 1);
    render(<App />);
    await advance(1000);

    // Tras recibir DELIVERED, no debe permanecer suscrito a un canal nuevo.
    server.channelSpy.mockClear();
    await advance(6000);
    expect(server.channelSpy).not.toHaveBeenCalled();
  });

  it("FLEET-A2: cierra el cajón admin y quita inert de <main> al cruzar de móvil a escritorio (> 40rem)", async () => {
    let listener: ((event: MediaQueryListEvent) => void) | null = null;
    const mql = {
      matches: true,
      media: "(max-width: 40rem)",
      addEventListener: vi.fn((_event: string, cb: (e: MediaQueryListEvent) => void) => {
        listener = cb;
      }),
      removeEventListener: vi.fn(),
    };
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mql),
    });

    try {
      window.history.replaceState({}, "", "/");
      render(<App />);

      const toggle = screen.getByRole("button", { name: "Abrir menú" });
      await act(async () => {
        toggle.click();
      });
      expect(screen.getByRole("main").hasAttribute("inert")).toBe(true);

      await act(async () => {
        mql.matches = false;
        listener?.({ matches: false } as MediaQueryListEvent);
      });
      expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });
});
