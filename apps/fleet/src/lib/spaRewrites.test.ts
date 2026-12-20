// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const { rewrites = [] } = JSON.parse(read("../../vercel.json")) as {
  rewrites?: { source: string; destination: string }[];
};

describe("rutas del cliente en Vercel (fleet)", () => {
  it("sirve /aprobaciones con y sin barra final", () => {
    expect(rewrites).toEqual([
      { source: "/aprobaciones", destination: "/index.html" },
      { source: "/aprobaciones/", destination: "/index.html" },
    ]);
  });
});
