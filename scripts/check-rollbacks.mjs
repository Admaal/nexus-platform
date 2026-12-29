/**
 * Verifica que todas las migraciones >= 20261130210000 tengan rollback, script de verificación
 * y estén incluidas tanto en la fase de reversión como en la de reaplicación de `.github/workflows/ci.yml`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MIN_ROLLBACK_TIMESTAMP = "20261130210000";
// La primera migración reversible verifica `SET ROLE anon; SELECT count(*) FROM public.telemetry` inline en ci.yml.
const INLINE_VERIFY_TIMESTAMPS = new Set(["20261130210000"]);

export function findRollbackCoverageIssues(rootDir) {
  const migrationsDir = join(rootDir, "supabase", "migrations");
  const rollbacksDir = join(rootDir, "supabase", "rollbacks");
  const ciPath = join(rootDir, ".github", "workflows", "ci.yml");

  if (!existsSync(migrationsDir) || !existsSync(rollbacksDir) || !existsSync(ciPath)) {
    return ["Faltan directorios supabase/migrations, supabase/rollbacks o .github/workflows/ci.yml"];
  }

  const ci = readFileSync(ciPath, "utf8");
  const migrations = readdirSync(migrationsDir)
    .filter((file) => /^\d{14}_.+\.sql$/.test(file))
    .sort();

  const issues = [];
  for (const file of migrations) {
    const timestamp = file.slice(0, 14);
    if (timestamp < MIN_ROLLBACK_TIMESTAMP) continue;

    const stem = file.slice(0, -4);
    const downFile = `${stem}.down.sql`;
    const altDownFile = `${stem}.sql`;
    const matchedDown = existsSync(join(rollbacksDir, downFile))
      ? downFile
      : existsSync(join(rollbacksDir, altDownFile))
        ? altDownFile
        : null;

    if (!matchedDown) {
      issues.push(`Falta rollback para ${file} (esperado supabase/rollbacks/${downFile})`);
    } else if (!ci.includes(`supabase/rollbacks/${matchedDown}`)) {
      issues.push(`ci.yml no ejecuta el rollback supabase/rollbacks/${matchedDown}`);
    }

    if (!INLINE_VERIFY_TIMESTAMPS.has(timestamp)) {
      const verifyFile = `${stem}.verify.sql`;
      if (!existsSync(join(rollbacksDir, verifyFile))) {
        issues.push(`Falta verificación para ${file} (esperado supabase/rollbacks/${verifyFile})`);
      } else if (!ci.includes(`supabase/rollbacks/${verifyFile}`)) {
        issues.push(`ci.yml no ejecuta la verificación supabase/rollbacks/${verifyFile}`);
      }
    }

    if (!ci.includes(`supabase/migrations/${file}`)) {
      issues.push(`ci.yml no reaplica la migración supabase/migrations/${file}`);
    }
  }

  return issues;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const issues = findRollbackCoverageIssues(root);
  if (issues.length > 0) {
    console.error("Cobertura incompleta de rollbacks:");
    for (const issue of issues) console.error(`  - ${issue}`);
    process.exit(1);
  }
  console.log("OK: todas las migraciones >= 20261130210000 tienen rollback, verify y cobertura en ci.yml.");
}
