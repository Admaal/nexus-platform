// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const { rewrites = [] } = JSON.parse(read("../../vercel.json")) as {
  rewrites?: { source: string; destination: string }[];
};

// Cada ruta del cliente necesita su rewrite: sin él, recargarla da 404 en Vercel.
const clientRoutes = [...read("../App.tsx").matchAll(/<Route\s+path="([^"]+)"/g)]
  .map((match) => match[1])
  .filter((path) => path !== "/");

describe("rutas del cliente en Vercel", () => {
  it("sirve la app al recargar cada ruta de App.tsx", () => {
    expect(clientRoutes).toContain("/checkout");
    expect(rewrites).toEqual(
      clientRoutes.map((source) => ({ source, destination: "/index.html" })),
    );
  });
});
