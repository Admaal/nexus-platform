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
});
