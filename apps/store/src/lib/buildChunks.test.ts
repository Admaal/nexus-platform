// @vitest-environment node
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const configFile = fileURLToPath(new URL("../../vite.config.ts", import.meta.url));

describe("buildChunks (STORE-A1, STORE-B4)", () => {
  it("no precarga checkout-forms ni la imagen hero en el HTML global y mantiene React fuera de checkout-forms", async () => {
    const built = await build({
      root,
      configFile,
      logLevel: "silent",
      build: { write: false },
    });

    const outputs = (Array.isArray(built) ? built : [built]).flatMap((bundle) =>
      "output" in bundle ? bundle.output : [],
    );

    const htmlAsset = outputs.find((item) => item.type === "asset" && item.fileName === "index.html");
    expect(htmlAsset).toBeDefined();
    const html = htmlAsset && htmlAsset.type === "asset" ? String(htmlAsset.source) : "";

    expect(html).not.toMatch(/checkout-forms/i);
    expect(html).not.toMatch(/CheckoutPage/i);
    expect(html).not.toMatch(/rel="preload"[^>]*hero-1024\.webp/i);

    const chunks = outputs.filter((item) => item.type === "chunk");
    const entryChunk = chunks.find((item) => item.isEntry);
    expect(entryChunk).toBeDefined();
    if (!entryChunk) return;

    const initialFiles = new Set<string>([entryChunk.fileName, ...entryChunk.imports]);
    const initialModules = chunks
      .filter((chunk) => initialFiles.has(chunk.fileName))
      .flatMap((chunk) => Object.keys(chunk.modules));

    expect(initialModules.some((id) => /[\\/]node_modules[\\/](?:zod|react-hook-form|@hookform)[\\/]/.test(id))).toBe(false);

    const lazyCheckoutChunk = chunks.find(
      (chunk) => !initialFiles.has(chunk.fileName) && Object.keys(chunk.modules).some((id) => /[\\/]node_modules[\\/]zod[\\/]/.test(id)),
    );
    expect(lazyCheckoutChunk).toBeDefined();
    if (lazyCheckoutChunk) {
      const lazyModules = Object.keys(lazyCheckoutChunk.modules);
      expect(lazyModules.some((id) => /[\\/]node_modules[\\/]react[\\/]/.test(id))).toBe(false);
    }
  }, 30_000);
});
