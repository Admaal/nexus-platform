// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface VercelConfig {
  headers: { source: string; headers: { key: string; value: string }[] }[];
}

function readHeaders(): Map<string, string> {
  const path = fileURLToPath(new URL("../../vercel.json", import.meta.url));
  const config = JSON.parse(readFileSync(path, "utf8")) as VercelConfig;
  const rule = config.headers.find((entry) => entry.source === "/(.*)");
  return new Map(rule?.headers.map((header) => [header.key, header.value]));
}

function parseCsp(value: string): Map<string, string[]> {
  return new Map(
    value
      .split(";")
      .map((part) => part.trim().split(/\s+/))
      .filter(([name]) => name)
      .map(([name, ...sources]) => [name ?? "", sources]),
  );
}

describe("cabeceras de seguridad de la tienda", () => {
  it("prohíbe incrustar la tienda en un marco", () => {
    const headers = readHeaders();
    const csp = parseCsp(headers.get("Content-Security-Policy") ?? "");

    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("solo ejecuta y carga recursos propios, más Cloudflare Turnstile para el asistente", () => {
    const csp = parseCsp(readHeaders().get("Content-Security-Policy") ?? "");

    expect(csp.get("default-src")).toEqual(["'self'"]);
    expect(csp.get("script-src")).toEqual(["'self'", "https://challenges.cloudflare.com"]);
    // El reto de Turnstile vive en un iframe de Cloudflare; ningún otro origen puede incrustarse.
    expect(csp.get("frame-src")).toEqual(["https://challenges.cloudflare.com"]);
    expect(csp.get("style-src")).toEqual(["'self'"]);
    expect(csp.get("font-src")).toEqual(["'self'"]);
    expect(csp.get("img-src")).toEqual(["'self'", "data:"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'self'"]);
    expect(csp.get("form-action")).toEqual(["'self'"]);
  });

  it("solo conecta consigo misma, con Supabase por HTTPS y WSS y con Turnstile", () => {
    const csp = parseCsp(readHeaders().get("Content-Security-Policy") ?? "");

    expect(csp.get("connect-src")).toEqual([
      "'self'",
      "https://*.supabase.co",
      "wss://*.supabase.co",
      "https://challenges.cloudflare.com",
    ]);
  });

  it("envía el resto de cabeceras de endurecimiento", () => {
    const headers = readHeaders();
    const csp = parseCsp(headers.get("Content-Security-Policy") ?? "");

    expect(csp.has("upgrade-insecure-requests")).toBe(true);
    expect(headers.get("Strict-Transport-Security")).toMatch(/max-age=\d+/);
    expect(headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin-allow-popups");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
  });
});
