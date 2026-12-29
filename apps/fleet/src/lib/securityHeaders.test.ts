import { describe, expect, it, vi } from "vitest";
import vercel from "../../vercel.json";
import { deviatedIcon, routeIcon } from "../constants/mapIcons";
import { getMapTileConfig } from "./mapTiles";

// Leaflet necesita DOM; aquí solo interesan las URLs de los iconos.
vi.mock("leaflet", () => ({
  default: {
    Icon: class {
      constructor(readonly options: { iconUrl: string; shadowUrl: string }) {}
    },
  },
}));

const rule = vercel.headers.find((entry) => entry.source === "/(.*)");
const headers = new Map(rule?.headers.map((header) => [header.key, header.value]));

const csp = new Map(
  (headers.get("Content-Security-Policy") ?? "")
    .split(";")
    .map((part) => part.trim().split(/\s+/))
    .map(([name, ...sources]) => [name ?? "", sources]),
);

/** Coincidencia mínima de CSP: esquema y host, con comodín de subdominio. */
function allows(directive: string, url: string): boolean {
  const target = new URL(url);
  return (csp.get(directive) ?? []).some((source) => {
    const match = source.match(/^([a-z]+):\/\/(\*\.)?([a-z0-9.-]+)$/i);
    if (!match) return false;
    const [, scheme, wildcard, host = ""] = match;
    if (target.protocol !== `${scheme}:`) return false;
    return wildcard ? target.hostname.endsWith(`.${host}`) : target.hostname === host;
  });
}

const tileUrl = (apiKey: string) =>
  getMapTileConfig(apiKey)
    .url.replace("{s}", "a")
    .replace(/\{[zxy]\}/g, "1")
    .replace("{r}", "@2x");

describe("cabeceras de seguridad de fleet", () => {
  it("prohíbe incrustar el panel en un marco", () => {
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("solo ejecuta código propio, sin inline ni eval", () => {
    expect(csp.get("default-src")).toEqual(["'self'"]);
    expect(csp.get("script-src")).toEqual(["'self'"]);
    expect(csp.get("style-src")).toEqual(["'self'"]);
    expect(csp.get("font-src")).toEqual(["'self'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'self'"]);
    expect(csp.get("form-action")).toEqual(["'self'"]);
  });

  it("deja cargar las teselas de CARTO y de OpenStreetMap", () => {
    expect(allows("img-src", tileUrl("clave"))).toBe(true);
    expect(allows("img-src", tileUrl(""))).toBe(true);
  });

  it("sirve los iconos de los marcadores desde el propio origen", () => {
    for (const icon of [routeIcon, deviatedIcon]) {
      const { iconUrl, shadowUrl } = icon.options as { iconUrl: string; shadowUrl?: string };
      expect(iconUrl).toMatch(/^\/(?!\/)/);
      expect(shadowUrl).toBeUndefined();
    }
    expect(csp.get("img-src")).toContain("'self'");
    expect(csp.get("img-src")).toContain("data:");
  });

  it("solo permite imágenes propias y las teselas del mapa", () => {
    expect(csp.get("img-src")).toEqual([
      "'self'",
      "data:",
      "https://*.basemaps.cartocdn.com",
      "https://*.tile.openstreetmap.org",
    ]);
  });

  it("conecta con Supabase por HTTPS y WSS, y con nadie más", () => {
    expect(allows("connect-src", "https://ref.supabase.co/functions/v1/telemetry-ingest")).toBe(true);
    expect(allows("connect-src", "wss://ref.supabase.co/realtime/v1/websocket")).toBe(true);
    expect(allows("connect-src", "https://ejemplo.com/")).toBe(false);
    expect(csp.get("connect-src")).toHaveLength(3);
  });

  it("envía el resto de cabeceras de endurecimiento", () => {
    expect(csp.get("frame-src")).toEqual(["'none'"]);
    expect(csp.has("upgrade-insecure-requests")).toBe(true);
    expect(headers.get("Strict-Transport-Security")).toMatch(/max-age=\d+/);
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    // CARTO y OSM identifican el origen por el Referer: no usar no-referrer.
    expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
    expect(headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
  });
});
