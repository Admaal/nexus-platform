import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "@supabase/supabase-js";
import { AuthProvider, useAuth } from "./AuthContext";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  signInAnonymously: vi.fn(),
  onAuthStateChange: vi.fn(),
  unsubscribe: vi.fn(),
}));

vi.mock("../lib/supabase", () => ({
  supabase: {
    auth: {
      getSession: mocks.getSession,
      signInAnonymously: mocks.signInAnonymously,
      onAuthStateChange: mocks.onAuthStateChange,
    },
  },
}));

const fakeUser = { id: "anon-1", is_anonymous: true } as User;

describe("AuthContext", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSession.mockResolvedValue({ data: { session: null } });
    mocks.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: mocks.unsubscribe } },
    });
  });

  it("deduplica llamadas concurrentes a ensureAuth y solo invoca signInAnonymously una vez", async () => {
    let resolveSignIn!: (value: { data: { user: User }; error: null }) => void;
    mocks.signInAnonymously.mockImplementation(
      () => new Promise((resolve) => { resolveSignIn = resolve; }),
    );

    let exposedEnsureAuth!: () => Promise<User | null>;
    function Consumer() {
      const { ensureAuth } = useAuth();
      exposedEnsureAuth = ensureAuth;
      return null;
    }

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>,
    );

    await waitFor(() => expect(mocks.signInAnonymously).toHaveBeenCalledTimes(1));

    const p1 = exposedEnsureAuth();
    const p2 = exposedEnsureAuth();

    expect(mocks.signInAnonymously).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSignIn({ data: { user: fakeUser }, error: null });
      await Promise.all([p1, p2]);
    });

    await expect(p1).resolves.toEqual(fakeUser);
    await expect(p2).resolves.toEqual(fakeUser);
    expect(mocks.signInAnonymously).toHaveBeenCalledTimes(1);
  });

  it("permite reintentar ensureAuth después de un error sin quedar atascado", async () => {
    mocks.signInAnonymously
      .mockResolvedValueOnce({ data: { user: null }, error: new Error("network") })
      .mockResolvedValueOnce({ data: { user: fakeUser }, error: null });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let exposedEnsureAuth!: () => Promise<User | null>;
    function Consumer() {
      const { ensureAuth } = useAuth();
      exposedEnsureAuth = ensureAuth;
      return null;
    }

    render(
      <AuthProvider>
        <Consumer />
      </AuthProvider>,
    );

    await waitFor(() => expect(mocks.signInAnonymously).toHaveBeenCalledTimes(1));
    await expect(exposedEnsureAuth()).resolves.toEqual(fakeUser);
    expect(mocks.signInAnonymously).toHaveBeenCalledTimes(2);
    errorSpy.mockRestore();
  });

  it("registra el error de getSession() y memoiza el valor del contexto entre re-renders", async () => {
    const sessionErr = new Error("storage unavailable");
    mocks.getSession.mockResolvedValueOnce({ data: { session: null }, error: sessionErr });
    mocks.signInAnonymously.mockResolvedValueOnce({ data: { user: fakeUser }, error: null });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const seenValues: ReturnType<typeof useAuth>[] = [];
    function Spy() {
      seenValues.push(useAuth());
      return null;
    }

    const { rerender } = render(
      <AuthProvider>
        <Spy />
      </AuthProvider>,
    );

    await waitFor(() => expect(seenValues.at(-1)?.user).toEqual(fakeUser));
    expect(errorSpy).toHaveBeenCalledWith("Error al leer la sesión:", sessionErr);

    const beforeRerender = seenValues.at(-1);
    rerender(
      <AuthProvider>
        <Spy />
      </AuthProvider>,
    );
    expect(seenValues.at(-1)).toBe(beforeRerender);
    errorSpy.mockRestore();
  });
});
