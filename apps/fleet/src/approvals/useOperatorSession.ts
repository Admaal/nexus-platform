import { useCallback, useEffect, useRef, useState } from "react";
import { getSupabase } from "../lib/supabase";

/** Sesión del panel de aprobaciones: quién ha entrado y si su cuenta es de operador (ADR 0016). */
export type OperatorSession =
  | { readonly state: "loading" }
  | { readonly state: "signed-out" }
  | { readonly state: "not-operator" }
  | { readonly state: "operator" }
  | { readonly state: "error" };

export type SignInOutcome = "ok" | "invalid-credentials" | "network-error";

interface AuthErrorShape {
  readonly name?: string;
  readonly message?: string;
  readonly status?: unknown;
}

function isInvalidRefreshError(error: AuthErrorShape): boolean {
  const status = Number(error.status);
  if (status === 400 || status === 401) return true;
  return /invalid refresh token|refresh_token_not_found|session_not_found/i.test(error.message ?? "");
}

function isNetworkAuthError(error: AuthErrorShape): boolean {
  if (error.name === "AuthRetryableFetchError" || error.name === "AuthUnknownError") return true;
  if (error.status !== undefined && error.status !== null && error.status !== "") {
    const status = Number(error.status);
    if (!Number.isFinite(status) || status === 0 || status === 429 || status >= 500) return true;
  }
  return /failed to fetch|network|timeout|timed out/i.test(error.message ?? "");
}

export function useOperatorSession() {
  const [session, setSession] = useState<OperatorSession>({ state: "loading" });
  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  const inFlightRef = useRef<{ seq: number; promise: Promise<void> } | null>(null);

  // El rol se pregunta a la BD (is_operator), no se lee del token: es lo que comprueban las RPC.
  const resolve = useCallback((signedIn: boolean, force = false): Promise<void> => {
    if (!signedIn) {
      seqRef.current += 1;
      inFlightRef.current = null;
      if (aliveRef.current) setSession({ state: "signed-out" });
      return Promise.resolve();
    }
    if (!force && inFlightRef.current && inFlightRef.current.seq === seqRef.current) {
      return inFlightRef.current.promise;
    }

    const seq = ++seqRef.current;
    inFlightRef.current = null;
    const promise = (async () => {
      try {
        const { data, error } = await getSupabase().rpc("is_operator");
        if (!aliveRef.current || seqRef.current !== seq) return;
        if (error) {
          setSession({ state: "error" });
          return;
        }
        setSession({ state: data === true ? "operator" : "not-operator" });
      } catch {
        if (!aliveRef.current || seqRef.current !== seq) return;
        setSession({ state: "error" });
      }
    })().finally(() => {
      if (inFlightRef.current?.seq === seq) inFlightRef.current = null;
    });

    inFlightRef.current = { seq, promise };
    return promise;
  }, []);

  const handleSessionResponse = useCallback(
    async (
      response: Awaited<ReturnType<ReturnType<typeof getSupabase>["auth"]["getSession"]>>,
      force: boolean,
    ): Promise<void> => {
      if (!aliveRef.current) return;
      if (response.error) {
        if (isInvalidRefreshError(response.error)) {
          await resolve(false);
        } else {
          setSession({ state: "error" });
        }
        return;
      }
      await resolve(response.data.session !== null, force);
    },
    [resolve],
  );

  const revalidate = useCallback(async (): Promise<void> => {
    try {
      const response = await getSupabase().auth.getSession();
      await handleSessionResponse(response, true);
    } catch {
      if (aliveRef.current) setSession({ state: "error" });
    }
  }, [handleSessionResponse]);

  useEffect(() => {
    aliveRef.current = true;
    const auth = getSupabase().auth;
    void auth
      .getSession()
      .then((response) => handleSessionResponse(response, false))
      .catch(() => {
        if (aliveRef.current) setSession({ state: "error" });
      });
    const { data } = auth.onAuthStateChange((event, next) => {
      if (!aliveRef.current) return;
      if (event === "SIGNED_OUT") void resolve(false);
      else if (event === "SIGNED_IN") void resolve(next !== null, false);
      else if (event === "TOKEN_REFRESHED" || event === "USER_UPDATED") {
        void resolve(next !== null, true);
      }
    });
    return () => {
      aliveRef.current = false;
      seqRef.current += 1;
      inFlightRef.current = null;
      data.subscription.unsubscribe();
    };
  }, [handleSessionResponse, resolve]);

  const signIn = useCallback(async (email: string, password: string): Promise<SignInOutcome> => {
    try {
      const { data, error } = await getSupabase().auth.signInWithPassword({ email, password });
      if (error) return isNetworkAuthError(error) ? "network-error" : "invalid-credentials";
      if (!data.session) return "invalid-credentials";
      await resolve(true, false);
      return "ok";
    } catch {
      return "network-error";
    }
  }, [resolve]);

  const signOut = useCallback(async () => {
    seqRef.current += 1;
    inFlightRef.current = null;
    try {
      const { error } = await getSupabase().auth.signOut();
      if (error) {
        await getSupabase().auth.signOut({ scope: "local" }).catch(() => undefined);
      }
    } catch {
      // Si el cierre remoto falla, limpiamos el token local para evitar re-entrada involuntaria.
      await getSupabase().auth.signOut({ scope: "local" }).catch(() => undefined);
    } finally {
      if (aliveRef.current) setSession({ state: "signed-out" });
    }
  }, []);

  return { session, signIn, signOut, revalidate };
}
