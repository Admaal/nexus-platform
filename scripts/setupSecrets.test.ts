import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("setup-supabase-secrets.{sh,ps1} (CORE-A1..A3, CORE-M8)", () => {
  const ps1 = read("scripts/setup-supabase-secrets.ps1");
  const sh = read("scripts/setup-supabase-secrets.sh");

  it("CORE-A1: setup-supabase-secrets.ps1 no recibe secretos como parámetros CLI en texto claro", () => {
    const paramBlock = ps1.match(/param\s*\(([\s\S]*?)\r?\n\)/)?.[1] ?? "";
    expect(paramBlock).toContain("$ProjectRef");
    expect(paramBlock).toContain("$EnvFile");
    for (const secretParam of [
      "$OrderWorkerSecret",
      "$SenderEmail",
      "$BrevoApiKey",
      "$StripeSecretKey",
      "$StripeWebhookSecret",
      "$GoogleGenerativeAiApiKey",
      "$TurnstileSecretKey",
      "$AgentIpSalt",
      "$LangfuseSecretKey",
    ]) {
      expect(paramBlock).not.toContain(secretParam);
    }
  });

  it("CORE-A2: .ps1 serializa con comillas/escape godotenv, rechaza CR/LF/NUL, crea FileSecurity limpio y escribe LF", () => {
    expect(ps1).toContain("System.Security.AccessControl.FileSecurity");
    expect(ps1).toContain("Format-DotEnvLine");
    expect(ps1).toMatch(/\\r|\\n|\\0|`r|`n|`0/);
    expect(ps1).toContain("WriteAllText");
    expect(ps1).toContain('"`n"');
  });

  it("CORE-A2: .sh fija umask 077, trap EXIT INT TERM, rechaza CR/LF/NUL y escapa valores godotenv", () => {
    const umaskPos = sh.indexOf("umask 077");
    const mktempPos = sh.indexOf("mktemp");
    expect(umaskPos).toBeGreaterThan(-1);
    expect(mktempPos).toBeGreaterThan(umaskPos);
    expect(sh).toMatch(/trap\s+'[^']+'\s+EXIT\s+INT\s+TERM/);
    expect(sh).not.toContain("\r\n");
    expect(sh).toContain("\\\\");
    expect(sh).toContain('\\"');
  });

  it("CORE-A3: ambos scripts verifican .supabase/project-ref antes de db push --linked y fijan supabase@3.1.0", () => {
    for (const [name, content] of [
      ["sh", sh],
      ["ps1", ps1],
    ] as const) {
      expect(content, name).toContain(".supabase");
      expect(content, name).toContain("project-ref");
      expect(content, name).toContain("supabase@3.1.0");
      expect(content, name).not.toMatch(/npx\s+supabase\s+(secrets|db|functions)/);
    }
  });

  it("CORE-M8: BREVO solo obligatorio con EMAIL_PROVIDER=brevo e incluye variables nuevas", () => {
    for (const [name, content] of [
      ["sh", sh],
      ["ps1", ps1],
    ] as const) {
      expect(content, name).toContain("EMAIL_PROVIDER");
      expect(content, name).toContain("ORDER_MAX_ATTEMPTS");
      expect(content, name).toContain("TELEMETRY_RATE_LIMIT");
      expect(content, name).toContain("TELEMETRY_IP_SALT");
      expect(content, name).toContain("ALLOWED_ORIGINS");
    }
    // En .sh no debe exigir BREVO_API_KEY/SENDER_EMAIL incondicionalmente al inicio
    expect(sh).not.toMatch(/if\s+\[\s+-z\s+"\$\{ORDER_WORKER_SECRET:-\}"\s+\]\s+\|\|\s+\[\s+-z\s+"\$\{SENDER_EMAIL:-\}"\s+\]/);
  });

  it.skipIf(process.platform !== "win32")(
    "valida sintaxis AST de setup-supabase-secrets.ps1 y comportamiento real de Format-DotEnvLine en PowerShell",
    () => {
      const scriptPath = join(ROOT, "scripts", "setup-supabase-secrets.ps1").replace(/'/g, "''");
      const psCmd = `
        $errors = $null
        $tokens = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile('${scriptPath}', [ref]$tokens, [ref]$errors)
        if ($errors.Count -gt 0) { throw ("Parse errors: " + ($errors | ForEach-Object { $_.Message } | Out-String)) }
        $params = @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })
        if (($params -join ',') -ne 'ProjectRef,EnvFile') { throw ("Unexpected params: " + ($params -join ',')) }
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Format-DotEnvLine' }, $true)
        if (-not $fn) { throw 'Missing Format-DotEnvLine' }
        Invoke-Expression $fn.Extent.Text
        $line = Format-DotEnvLine -Key 'SECRET' -Value 'a#b $c "d" \\e'
        if ($line -ne 'SECRET="a#b \\$c \\"d\\" \\\\e"') { throw "Unexpected line: $line" }
        $rejected = $false
        try { Format-DotEnvLine -Key 'SECRET' -Value "line1\`nline2" | Out-Null } catch { $rejected = $true }
        if (-not $rejected) { throw 'Did not reject newline' }
        Write-Output 'OK'
      `;
      const out = execFileSync("powershell", ["-NoProfile", "-Command", psCmd], { encoding: "utf8" }).trim();
      expect(out).toBe("OK");
    },
  );

  it.skipIf(process.platform === "win32")("valida sintaxis bash y comportamiento real de write_secret en setup-supabase-secrets.sh", () => {
    const shPath = join(ROOT, "scripts", "setup-supabase-secrets.sh");
    execFileSync("bash", ["-n", shPath], { stdio: "pipe" });
    const out = execFileSync(
      "bash",
      [
        "-euo",
        "pipefail",
        "-c",
        `
          ENV_FILE="$(mktemp)"
          trap 'rm -f "$ENV_FILE"' EXIT
          eval "$(sed -n '/^write_secret()/,/^}/p' "$1")"
          write_secret SECRET 'a#b $c "d" \\e'
          cat "$ENV_FILE"
        `,
        "_",
        shPath,
      ],
      { encoding: "utf8" },
    ).trim();
    expect(out).toBe('SECRET="a#b \\$c \\"d\\" \\\\e"');
  });
});

describe("higiene de CI, E2E y documentación (CORE-M3..M8, CORE-B4)", () => {
  it("CORE-M7: README.md no recomienda --no-verify-jwt global", () => {
    expect(read("README.md")).not.toContain("--no-verify-jwt");
  });

  it("CORE-M8: supabase/.env.secrets.example documenta ALLOWED_ORIGINS, TELEMETRY_IP_SALT, ORDER_MAX_ATTEMPTS y TELEMETRY_RATE_LIMIT", () => {
    const example = read("supabase/.env.secrets.example");
    for (const key of ["ALLOWED_ORIGINS", "TELEMETRY_IP_SALT", "ORDER_MAX_ATTEMPTS", "TELEMETRY_RATE_LIMIT"]) {
      expect(example).toContain(key);
    }
  });

  it("CORE-M4 y CORE-B4: ci.yml acota secretos locales, verifica rollbacks/deno y pone permissions: {} en gate", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).not.toMatch(/>>\s*"\$GITHUB_ENV"/);
    expect(ci).toContain("scripts/check-deno-versions.mjs");
    expect(ci).toContain("scripts/check-rollbacks.mjs");
    expect(ci).toMatch(/gate:\s*\r?\n[\s\S]*?permissions:\s*\{\}/);
  });

  it("CORE-M5: agent-evals.yml evita fallar en forks, amplía paths y fija retention-days: 7", () => {
    const evals = read(".github/workflows/agent-evals.yml");
    expect(evals).toContain("supabase/functions/_shared/**");
    expect(evals).toContain("supabase/migrations/**");
    expect(evals).toContain("retention-days: 7");
    expect(evals).toContain("head.repo.full_name == github.repository");
  });

  it("CORE-M3: playwright.config.ts pasa VITE_STORE_URL en fleetEnv", () => {
    const pw = read("playwright.config.ts");
    expect(pw).toContain("VITE_STORE_URL");
  });
});
