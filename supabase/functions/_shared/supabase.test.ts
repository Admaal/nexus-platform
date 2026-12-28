import { describe, expect, it, vi } from "vitest";
import { extractBearerToken, verifyBearerUser } from "./supabase.ts";

describe("_shared/supabase", () => {
  it("extractBearerToken extrae el JWT de cabeceras Bearer válidas y rechaza formatos inválidos", () => {
    expect(extractBearerToken("Bearer eyJabc.def.ghi")).toBe("eyJabc.def.ghi");
    expect(extractBearerToken("bearer  tok_123  ")).toBe("tok_123");
    expect(extractBearerToken("Basic abc")).toBeNull();
    expect(extractBearerToken("Bearer   ")).toBeNull();
    expect(extractBearerToken(null)).toBeNull();
  });

  it("verifyBearerUser devuelve 401 ante cabecera ausente/inválida o usuario nulo y 503 ante fallo 5xx de Auth", async () => {
    const getUser = vi.fn();
    expect(await verifyBearerUser(null, getUser)).toEqual({ ok: false, status: 401 });
    expect(await verifyBearerUser("Basic xyz", getUser)).toEqual({ ok: false, status: 401 });
    expect(getUser).not.toHaveBeenCalled();

    getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: "invalid jwt", status: 401 } });
    expect(await verifyBearerUser("Bearer bad", getUser)).toEqual({ ok: false, status: 401 });

    getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: "auth down", status: 503 } });
    expect(await verifyBearerUser("Bearer tok", getUser)).toEqual({ ok: false, status: 503, error: "auth down" });

    getUser.mockResolvedValueOnce({ data: { user: { id: "u-1" } }, error: null });
    expect(await verifyBearerUser("Bearer good", getUser)).toEqual({ ok: true, userId: "u-1", jwt: "good" });
    expect(getUser).toHaveBeenLastCalledWith("good");
  });

  it("verifyBearerUser clasifica AuthRetryableFetchError/AuthUnknownError/status 0/429 como 503 y rechaza cuentas borradas o baneadas con 401", async () => {
    const getUser = vi.fn();
    const now = () => Date.parse("2026-12-28T12:00:00Z");

    getUser.mockResolvedValueOnce({ data: { user: null }, error: { name: "AuthRetryableFetchError", message: "fetch failed", status: 0 } });
    expect(await verifyBearerUser("Bearer tok", getUser, now)).toEqual({ ok: false, status: 503, error: "fetch failed" });

    getUser.mockResolvedValueOnce({ data: { user: null }, error: { name: "AuthUnknownError", message: "timeout" } });
    expect(await verifyBearerUser("Bearer tok", getUser, now)).toEqual({ ok: false, status: 503, error: "timeout" });

    getUser.mockResolvedValueOnce({ data: { user: null }, error: { message: "rate limited", status: 429 } });
    expect(await verifyBearerUser("Bearer tok", getUser, now)).toEqual({ ok: false, status: 503, error: "rate limited" });

    getUser.mockResolvedValueOnce({ data: { user: { id: "u-del", deleted_at: "2026-12-27T00:00:00Z" } }, error: null });
    expect(await verifyBearerUser("Bearer tok", getUser, now)).toEqual({ ok: false, status: 401 });

    getUser.mockResolvedValueOnce({ data: { user: { id: "u-ban", banned_until: "2026-12-28T13:00:00Z" } }, error: null });
    expect(await verifyBearerUser("Bearer tok", getUser, now)).toEqual({ ok: false, status: 401 });

    getUser.mockResolvedValueOnce({ data: { user: { id: "u-badban", banned_until: "not-a-date" } }, error: null });
    expect(await verifyBearerUser("Bearer tok", getUser, now)).toEqual({ ok: false, status: 401 });

    getUser.mockResolvedValueOnce({ data: { user: { id: "u-unban", banned_until: "2026-12-28T11:00:00Z" } }, error: null });
    expect(await verifyBearerUser("Bearer tok", getUser, now)).toEqual({ ok: true, userId: "u-unban", jwt: "tok" });
  });
});
