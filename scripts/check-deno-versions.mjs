/**
 * Verifica que las versiones `npm:<pkg>@<ver>` en todos los `supabase/functions/&#42;/deno.json`
 * coincidan con las dependencias declaradas en `package.json` (evita desfases tras Dependabot).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NPM_SPEC = /^npm:((?:@[^/@]+\/)?[^/@]+)@([^/]+)(?:\/.*)?$/;

function cleanVersion(range) {
  return String(range).trim().replace(/^[\^~]/, "");
}

export function findDenoVersionMismatches(rootDir) {
  const pkgPath = join(rootDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const declared = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  };

  const functionsDir = join(rootDir, "supabase", "functions");
  if (!existsSync(functionsDir)) return [];

  const mismatches = [];
  const entries = readdirSync(functionsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const denoPath = join(functionsDir, entry.name, "deno.json");
    if (!existsSync(denoPath)) continue;

    const deno = JSON.parse(readFileSync(denoPath, "utf8"));
    const imports = deno.imports ?? {};
    for (const [alias, spec] of Object.entries(imports)) {
      if (typeof spec !== "string" || !spec.startsWith("npm:")) continue;
      const match = NPM_SPEC.exec(spec);
      if (!match) {
        mismatches.push(`supabase/functions/${entry.name}/deno.json: spec no reconocido para "${alias}" (${spec})`);
        continue;
      }
      const [, pkgName, denoVer] = match;
      const pkgRange = declared[pkgName];
      if (!pkgRange) {
        mismatches.push(
          `supabase/functions/${entry.name}/deno.json: "${pkgName}@${denoVer}" no está declarado en package.json`,
        );
        continue;
      }
      const expected = cleanVersion(pkgRange);
      if (denoVer !== expected) {
        mismatches.push(
          `supabase/functions/${entry.name}/deno.json: "${pkgName}" usa ${denoVer}, pero package.json declara ${pkgRange} (esperado ${expected})`,
        );
      }
    }
  }

  return mismatches;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const mismatches = findDenoVersionMismatches(root);
  if (mismatches.length > 0) {
    console.error("Desfase de versiones entre package.json y supabase/functions/*/deno.json:");
    for (const item of mismatches) console.error(`  - ${item}`);
    process.exit(1);
  }
  console.log("OK: versiones sincronizadas entre package.json y deno.json.");
}
