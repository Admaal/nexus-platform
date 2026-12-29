import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findDenoVersionMismatches } from "./check-deno-versions.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const tempDirs: string[] = [];

function createFixture(pkgDeps: Record<string, string>, fnImports: Record<string, Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "nexus-deno-check-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: pkgDeps }));
  for (const [fn, imports] of Object.entries(fnImports)) {
    const fnDir = join(dir, "supabase", "functions", fn);
    mkdirSync(fnDir, { recursive: true });
    writeFileSync(join(fnDir, "deno.json"), JSON.stringify({ imports }));
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-deno-versions (CORE-M6)", () => {
  it("el repositorio actual mantiene package.json y deno.json sincronizados", () => {
    expect(findDenoVersionMismatches(ROOT)).toEqual([]);
  });

  it("detecta divergencias de versión entre package.json y deno.json", () => {
    const dir = createFixture(
      { "@supabase/supabase-js": "^2.120.0", ai: "^7.1.5" },
      {
        "order-worker": {
          "@supabase/supabase-js": "npm:@supabase/supabase-js@2.119.0",
          "ai/test": "npm:ai@7.1.4/test",
        },
      },
    );
    const mismatches = findDenoVersionMismatches(dir);
    expect(mismatches).toHaveLength(2);
    expect(mismatches[0]).toContain("@supabase/supabase-js");
    expect(mismatches[1]).toContain("ai");
  });

  it("detecta un paquete presente en deno.json pero ausente en package.json", () => {
    const dir = createFixture({}, { "order-worker": { zod: "npm:zod@4.6.7" } });
    const mismatches = findDenoVersionMismatches(dir);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0]).toContain("zod");
  });
});
