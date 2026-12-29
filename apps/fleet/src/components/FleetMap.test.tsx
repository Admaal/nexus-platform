// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { FleetMap } from "./FleetMap";

const mapMocks = vi.hoisted(() => ({
  containerProps: null as Record<string, unknown> | null,
  markerProps: null as Record<string, unknown> | null,
  tileLayerProps: null as Record<string, unknown> | null,
  tileLayerHandlers: [] as unknown[],
}));

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children, ...props }: { children: ReactNode; [k: string]: unknown }) => {
    mapMocks.containerProps = props;
    return <div data-testid="leaflet-map">{children}</div>;
  },
  TileLayer: (props: Record<string, unknown>) => {
    mapMocks.tileLayerProps = props;
    mapMocks.tileLayerHandlers.push(props.eventHandlers);
    return null;
  },
  ZoomControl: () => null,
  Marker: ({ children, ...props }: { children: ReactNode; [k: string]: unknown }) => {
    mapMocks.markerProps = props;
    return <div data-testid="marker">{children}</div>;
  },
  Popup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useMap: () => ({ invalidateSize: vi.fn(), getContainer: () => document.createElement("div") }),
}));

vi.mock("../constants/mapIcons", () => ({
  routeIcon: {},
  deviatedIcon: {},
}));

const envMock = vi.hoisted(() => ({ CARTO_API_KEY: undefined as string | undefined, TRUCK_ID: "TRUCK-42" }));
vi.mock("../lib/env", () => ({
  env: envMock,
}));

describe("FleetMap", () => {
  afterEach(cleanup);

  it("expone región accesible, alt en marcador, sin style inline ni NEXUS-1 hardcodeado", () => {
    render(<FleetMap truckPosition={[39.86, -4.02]} isDeviated={false} vehicleLabel="Pedido 3F2A9C1E" />);

    expect(screen.getByRole("region", { name: /Mapa/i })).toBeTruthy();
    expect(mapMocks.containerProps?.style).toBeUndefined();
    expect(mapMocks.markerProps?.alt).toBeTruthy();
    expect(screen.getByText(/Pedido 3F2A9C1E/)).toBeTruthy();
    expect(screen.queryByText(/NEXUS-1/)).toBeNull();
  });

  it("FLEET-B2: memoiza eventHandlers de TileLayer y exige umbral de errores antes de degradar a OSM", async () => {
    const { act } = await import("@testing-library/react");
    envMock.CARTO_API_KEY = "carto-key";
    mapMocks.tileLayerHandlers = [];
    const { rerender } = render(<FleetMap truckPosition={[39.86, -4.02]} isDeviated={false} />);

    rerender(<FleetMap truckPosition={[39.5, -4.01]} isDeviated={false} />);
    expect(mapMocks.tileLayerHandlers[0]).toBe(mapMocks.tileLayerHandlers[1]);
    expect(String(mapMocks.tileLayerProps?.url)).toContain("cartocdn.com");

    const handler = (mapMocks.tileLayerProps?.eventHandlers as { tileerror: () => void }).tileerror;
    // Un solo error puntual no cambia inmediatamente a OSM.
    act(() => handler());
    expect(String(mapMocks.tileLayerProps?.url)).toContain("cartocdn.com");

    // Al alcanzar el umbral (3 errores) degrada a OSM.
    act(() => {
      handler();
      handler();
    });
    expect(String(mapMocks.tileLayerProps?.url)).toContain("openstreetmap.org");
    envMock.CARTO_API_KEY = undefined;
  });
});
