import { describe, expect, it } from "vitest";
import { ConfigError, parseStoreUrl, validateEnv } from "./env";

describe("env (fleet)", () => {
  it("parseStoreUrl acepta http(s), quita barra final y cae al valor por defecto ante protocolos inseguros o vacío", () => {
    expect(parseStoreUrl("https://store.example.com/")).toBe("https://store.example.com");
    expect(parseStoreUrl("http://localhost:5173/")).toBe("http://localhost:5173");
    expect(parseStoreUrl("")).toBe("http://localhost:5173");
    expect(parseStoreUrl("   ")).toBe("http://localhost:5173");
    expect(parseStoreUrl("javascript:alert(1)")).toBe("http://localhost:5173");
    expect(parseStoreUrl("data:text/html,<script>1</script>")).toBe("http://localhost:5173");
  });

  it("validateEnv exige variables requeridas y formato URL http(s) en SUPABASE_URL y TELEMETRY_INGEST_URL", () => {
    const valid = {
      SUPABASE_URL: "https://abc.supabase.co",
      SUPABASE_ANON_KEY: "anon-key",
      TELEMETRY_INGEST_URL: "https://abc.supabase.co/functions/v1/telemetry-ingest",
      TRUCK_ID: "truck-1",
      STORE_URL: "https://store.example.com",
      CARTO_API_KEY: undefined,
    };
    expect(() => validateEnv(valid)).not.toThrow();
    expect(() => validateEnv({ ...valid, SUPABASE_URL: "ftp://bad.test" })).toThrow(ConfigError);
    expect(() => validateEnv({ ...valid, TELEMETRY_INGEST_URL: "not-a-url" })).toThrow(ConfigError);
    expect(() => validateEnv({ ...valid, SUPABASE_ANON_KEY: "   " })).toThrow(ConfigError);
    expect(() => validateEnv({ ...valid, STORE_URL: "javascript:alert(1)" })).toThrow(ConfigError);
  });
});
