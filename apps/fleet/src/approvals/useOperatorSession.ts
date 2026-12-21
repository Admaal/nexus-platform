import { useCallback, useEffect, useRef, useState } from "react";
import { getSupabase } from "../lib/supabase";

/** Sesión del panel de aprobaciones: quién ha entrado y si su cuenta es de operador (ADR 0016). */
export type OperatorSession =
  | { readonly state: "loading" }
  | { readonly state: "signed-out" }
  | { readonly state: "not-operator" }
  | { readonly state: "operator" };

export function useOperatorSession() {
  const [session, setSession] = useState<OperatorSession>({ state: "loading" });
  const aliveRef = useRef(true);
  const seqRef = useRef(0);
  const inFlightRef = useRef<{ seq: number; promise: Promise<void> } | null>(null);

  // El rol se pregunta a la BD (is_operator), no se lee del token: es lo que comprueban las RPC.
  const resolve = useCallback((signedIn: boolean): Promise<void> => {
    if (!signedIn) {
      seqRef.current += 1;
      inFlightRef.current = null;
      if (aliveRef.current) setSession({ state: "signed-out" });
      return Promise.resolve();
    }
    if (inFlightRef.current && inFlightRef.current.seq === seqRef.current) {
      return inFlightRef.current.promise;
    }

    const seq = ++seqRef.current;
    const promise = (async () => {
      try {
        const { data, error } = await getSupabase().rpc("is_operator");
        if (!aliveRef.current || seqRef.current !== seq) return;
        setSession({ state: !error && data === true ? "operator" : "not-operator" });
      } catch {
        if (!aliveRef.current || seqRef.current !== seq) return;
        setSession({ state: "not-operator" });
      }
    })().finally(() => {
      if (inFlightRef.current?.seq === seq) inFlightRef.current = null;
    });

    inFlightRef.current = { seq, promise };
    return promise;
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    const auth = getSupabase().auth;
    void auth
      .getSession()
      .then(({ data }) => {
        if (aliveRef.current) void resolve(data.session !== null);
      })
      .catch(() => {
        if (aliveRef.current) void resolve(false);
      });
    const { data } = auth.onAuthStateChange((event, next) => {
      if (!aliveRef.current) return;
      if (event === "SIGNED_OUT") void resolve(false);
      else if (event === "SIGNED_IN") void resolve(next !== null);
    });
    return () => {
      aliveRef.current = false;
      seqRef.current += 1;
      inFlightRef.current = null;
      data.subscription.unsubscribe();
    };
  }, [resolve]);

  const signIn = useCallback(async (email: string, password: string): Promise<boolean> => {
    try {
      const { data, error } = await getSupabase().auth.signInWithPassword({ email, password });
      if (error || !data.session) return false;
      await resolve(true);
      return true;
    } catch {
      return false;
    }
  }, [resolve]);

  const signOut = useCallback(async () => {
    seqRef.current += 1;
    inFlightRef.current = null;
    try {
      await getSupabase().auth.signOut();
    } catch {
      // Cerramos la sesión local incluso si la llamada de red falla.
    } finally {
      if (aliveRef.current) setSession({ state: "signed-out" });
    }
  }, []);

  return { session, signIn, signOut };
}
