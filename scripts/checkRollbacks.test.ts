import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { findRollbackCoverageIssues } from "./check-rollbacks.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const tempDirs: string[] = [];

function createFixture(opts: { migrations: string[]; rollbacks: string[]; ciContent: string }): string {
  const dir = mkdtempSync(join(tmpdir(), "nexus-rollback-check-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "supabase", "migrations"), { recursive: true });
  mkdirSync(join(dir, "supabase", "rollbacks"), { recursive: true });
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  for (const m of opts.migrations) writeFileSync(join(dir, "supabase", "migrations", m), "-- sql\n");
  for (const r of opts.rollbacks) writeFileSync(join(dir, "supabase", "rollbacks", r), "-- sql\n");
  writeFileSync(join(dir, ".github", "workflows", "ci.yml"), opts.ciContent);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-rollbacks (CORE-M4)", () => {
  it("el repositorio actual cubre todas las migraciones >= 20261130210000 en rollbacks y ci.yml", () => {
    expect(findRollbackCoverageIssues(ROOT)).toEqual([]);
  });

  it("falla si una migración nueva no tiene rollback, verify o referencia en ci.yml", () => {
    const dir = createFixture({
      migrations: ["20261130210000_private_telemetry.sql", "20261229100000_new_feature.sql"],
      rollbacks: ["20261130210000_private_telemetry.sql"],
      ciContent: `
        run_sql supabase/rollbacks/20261130210000_private_telemetry.sql
        run_sql supabase/migrations/20261130210000_private_telemetry.sql
      `,
    });
    const issues = findRollbackCoverageIssues(dir);
    expect(issues.some((msg) => msg.includes("20261229100000_new_feature"))).toBe(true);
    expect(issues.length).toBeGreaterThanOrEqual(2);
  });
});
