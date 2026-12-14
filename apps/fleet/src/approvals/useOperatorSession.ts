import { useCallback, useEffect, useState } from "react";
import { getSupabase } from "../lib/supabase";

/** Sesión del panel de aprobaciones: quién ha entrado y si su cuenta es de operador (ADR 0016). */
export type OperatorSession =
  | { readonly state: "loading" }
  | { readonly state: "signed-out" }
  | { readonly state: "not-operator" }
  | { readonly state: "operator" };

export function useOperatorSession() {
  const [session, setSession] = useState<OperatorSession>({ state: "loading" });

  // El rol se pregunta a la BD (is_operator), no se lee del token: es lo que comprueban las RPC.
  const resolve = useCallback(async (signedIn: boolean) => {
    if (!signedIn) {
      setSession({ state: "signed-out" });
      return;
    }
    const { data, error } = await getSupabase().rpc("is_operator");
    setSession({ state: !error && data === true ? "operator" : "not-operator" });
  }, []);

  useEffect(() => {
    const auth = getSupabase().auth;
    let alive = true;
    void auth.getSession().then(({ data }) => {
      if (alive) void resolve(data.session !== null);
    });
    const { data } = auth.onAuthStateChange((event, next) => {
      if (event === "SIGNED_OUT") setSession({ state: "signed-out" });
      else if (event === "SIGNED_IN" && alive) void resolve(next !== null);
    });
    return () => {
      alive = false;
      data.subscription.unsubscribe();
    };
  }, [resolve]);

  const signIn = useCallback(async (email: string, password: string): Promise<boolean> => {
    const { data, error } = await getSupabase().auth.signInWithPassword({ email, password });
    if (error || !data.session) return false;
    await resolve(true);
    return true;
  }, [resolve]);

  const signOut = useCallback(async () => {
    await getSupabase().auth.signOut();
    setSession({ state: "signed-out" });
  }, []);

  return { session, signIn, signOut };
}
