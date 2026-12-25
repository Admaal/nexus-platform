// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const { rewrites = [] } = JSON.parse(read("../../vercel.json")) as {
  rewrites?: { source: string; destination: string }[];
};

// Cada ruta real del cliente necesita su rewrite: sin él, recargarla da 404 en Vercel.
// La ruta comodín "*" es el fallback 404 de cliente y no debe reescribirse en Vercel.
const clientRoutes = [...read("../App.tsx").matchAll(/<Route\s+path="([^"]+)"/g)]
  .map((match) => match[1])
  .filter((path) => path !== "/" && path !== "*");

describe("rutas del cliente en Vercel", () => {
  it("sirve la app al recargar cada ruta de App.tsx, con o sin barra final", () => {
    expect(clientRoutes).toContain("/checkout");
    // Vercel compara la ruta tal cual: la barra final necesita su propia entrada.
    expect(rewrites).toEqual(
      clientRoutes
        .flatMap((route) => [route, `${route}/`])
        .map((source) => ({ source, destination: "/index.html" })),
    );
  });
});
