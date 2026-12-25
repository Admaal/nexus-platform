// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { FleetMap } from "./FleetMap";

const mapMocks = vi.hoisted(() => ({
  containerProps: null as Record<string, unknown> | null,
  markerProps: null as Record<string, unknown> | null,
}));

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children, ...props }: { children: ReactNode; [k: string]: unknown }) => {
    mapMocks.containerProps = props;
    return <div data-testid="leaflet-map">{children}</div>;
  },
  TileLayer: () => null,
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

vi.mock("../lib/env", () => ({
  env: { CARTO_API_KEY: undefined, TRUCK_ID: "TRUCK-42" },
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
});
