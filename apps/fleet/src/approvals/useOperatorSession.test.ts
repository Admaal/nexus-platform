// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useOperatorSession } from "./useOperatorSession";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  refreshSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
  rpc: vi.fn(),
  authListener: null as ((event: string, session: unknown) => void) | null,
}));

vi.mock("../lib/supabase", () => ({
  getSupabase: () => ({
    auth: {
      getSession: mocks.getSession,
      refreshSession: mocks.refreshSession,
      onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
        mocks.authListener = cb;
        return mocks.onAuthStateChange(cb);
      },
      signInWithPassword: mocks.signInWithPassword,
      signOut: mocks.signOut,
    },
    rpc: mocks.rpc,
  }),
}));

describe("useOperatorSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authListener = null;
    mocks.getSession.mockResolvedValue({ data: { session: null } });
    mocks.refreshSession.mockResolvedValue({ data: { session: null }, error: null });
    mocks.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    });
    mocks.signOut.mockResolvedValue({ error: null });
  });

  it("una respuesta tardía de is_operator no sobrescribe un cierre de sesión reciente", async () => {
    let resolveOperator!: (value: { data: boolean; error: null }) => void;
    mocks.getSession.mockResolvedValue({ data: { session: { user: { id: "op" } } } });
    mocks.rpc.mockImplementation(
      () => new Promise((resolve) => { resolveOperator = resolve; }),
    );

    const { result } = renderHook(() => useOperatorSession());

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledWith("is_operator"));
    expect(result.current.session.state).toBe("loading");

    // El usuario cierra sesión mientras is_operator sigue en vuelo.
    await act(async () => {
      await result.current.signOut();
    });
    expect(result.current.session.state).toBe("signed-out");

    // Llega la respuesta tardía de is_operator: NO debe volver a "operator".
    await act(async () => {
      resolveOperator({ data: true, error: null });
      await Promise.resolve();
    });
    expect(result.current.session.state).toBe("signed-out");
  });

  it("deduplica is_operator cuando signIn y SIGNED_IN coinciden", async () => {
    let resolveOperator!: (value: { data: boolean; error: null }) => void;
    mocks.signInWithPassword.mockImplementation(async () => {
      const session = { user: { id: "op" } };
      mocks.authListener?.("SIGNED_IN", session);
      return { data: { session }, error: null };
    });
    mocks.rpc.mockImplementation(
      () => new Promise((resolve) => { resolveOperator = resolve; }),
    );

    const { result } = renderHook(() => useOperatorSession());
    await waitFor(() => expect(result.current.session.state).toBe("signed-out"));

    let signInPromise!: Promise<string>;
    act(() => {
      signInPromise = result.current.signIn("op@nexus.test", "secret");
    });

    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveOperator({ data: true, error: null });
      await signInPromise;
    });

    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(result.current.session.state).toBe("operator");
  });

  it("pasa a estado error si is_operator falla y permite revalidar; reacciona a TOKEN_REFRESHED y cae a signOut local", async () => {
    mocks.getSession.mockResolvedValue({ data: { session: { user: { id: "op" } } } });
    mocks.rpc
      .mockResolvedValueOnce({ data: null, error: { message: "db down" } })
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: false, error: null });

    const { result } = renderHook(() => useOperatorSession());
    await waitFor(() => expect(result.current.session.state).toBe("error"));

    await act(async () => {
      await result.current.revalidate();
    });
    expect(result.current.session.state).toBe("operator");

    await act(async () => {
      mocks.authListener?.("TOKEN_REFRESHED", { user: { id: "op" } });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.session.state).toBe("not-operator"));

    mocks.signOut
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce({ error: null });
    await act(async () => {
      await result.current.signOut();
    });
    expect(mocks.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(result.current.session.state).toBe("signed-out");
  });

  it("FLEET-A3: revalidate() fuerza una nueva llamada a is_operator aunque haya una previa en vuelo y maneja error en getSession()", async () => {
    let resolveFirst!: (v: { data: boolean; error: null }) => void;
    let calls = 0;
    mocks.getSession.mockResolvedValue({ data: { session: { user: { id: "op" } } }, error: null });
    mocks.rpc.mockImplementation(() => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => { resolveFirst = resolve; });
      return Promise.resolve({ data: false, error: null });
    });

    const { result } = renderHook(() => useOperatorSession());
    await waitFor(() => expect(mocks.rpc).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.revalidate();
    });
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(result.current.session.state).toBe("not-operator");

    await act(async () => {
      resolveFirst({ data: true, error: null });
      await Promise.resolve();
    });
    expect(result.current.session.state).toBe("not-operator");

    mocks.getSession.mockResolvedValueOnce({ data: { session: null }, error: { message: "network", status: 503 } });
    const second = renderHook(() => useOperatorSession());
    await waitFor(() => expect(second.result.current.session.state).toBe("error"));
  });

  it("FLEET-A1: ante rechazo JWT en is_operator intenta refreshSession una vez y pasa a signed-out si el refresh es inválido", async () => {
    mocks.getSession.mockResolvedValue({ data: { session: { user: { id: "op" } } }, error: null });
    mocks.rpc
      .mockResolvedValueOnce({ data: true, error: null })
      // En revalidate: is_operator falla con JWT rechazado (PGRST301 / 401), tras refreshSession() funciona.
      .mockResolvedValueOnce({ data: null, error: { code: "PGRST301", message: "JWT expired" }, status: 401 })
      .mockResolvedValueOnce({ data: true, error: null })
      // Segundo revalidate: is_operator falla con 401 y refreshSession falla con 401 -> signed-out.
      .mockResolvedValueOnce({ data: null, error: { code: "PGRST303", message: "JWT invalid" }, status: 401 });
    mocks.refreshSession
      .mockResolvedValueOnce({ data: { session: { user: { id: "op" } } }, error: null })
      .mockResolvedValueOnce({ data: { session: null }, error: { message: "Invalid Refresh Token", status: 400 } });

    const { result } = renderHook(() => useOperatorSession());
    await waitFor(() => expect(result.current.session.state).toBe("operator"));

    await act(async () => {
      await result.current.revalidate();
    });
    expect(mocks.refreshSession).toHaveBeenCalledTimes(1);
    expect(result.current.session.state).toBe("operator");

    await act(async () => {
      await result.current.revalidate();
    });
    expect(mocks.refreshSession).toHaveBeenCalledTimes(2);
    expect(result.current.session.state).toBe("signed-out");
  });

  it("FLEET-M1: un getSession() lento en vuelo no sobrescribe un signOut() posterior", async () => {
    let resolveSession!: (v: { data: { session: null }; error: { message: string; status: number } }) => void;
    mocks.getSession.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSession = resolve; }),
    );

    const { result } = renderHook(() => useOperatorSession());
    await act(async () => {
      await result.current.signOut();
    });
    expect(result.current.session.state).toBe("signed-out");

    await act(async () => {
      resolveSession({ data: { session: null }, error: { message: "network", status: 503 } });
      await Promise.resolve();
    });
    expect(result.current.session.state).toBe("signed-out");
  });
});
