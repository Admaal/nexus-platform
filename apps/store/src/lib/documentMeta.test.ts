// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const html = readFileSync(fileURLToPath(new URL("../../index.html", import.meta.url)), "utf8");

describe("metadatos del documento (store)", () => {
  it('declara lang="es" en index.html', () => {
    expect(html).toMatch(/<html\b[^>]*\blang="es"/i);
  });
});
