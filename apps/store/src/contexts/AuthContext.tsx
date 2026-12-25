import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { User } from "@supabase/supabase-js";
import { supabase } from "../lib/supabase";

interface AuthContextValue {
  user: User | null;
  loadingAuth: boolean;
  ensureAuth: () => Promise<User | null>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loadingAuth, setLoadingAuth] = useState(true);
  const inFlightRef = useRef<Promise<User | null> | null>(null);
  const mountedRef = useRef(true);

  const ensureAuth = useCallback((): Promise<User | null> => {
    if (inFlightRef.current) return inFlightRef.current;

    const request = (async () => {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) {
        console.error("Error al leer la sesión:", sessionError);
      }
      if (session?.user) {
        if (mountedRef.current) setUser(session.user);
        return session.user;
      }

      const { data, error } = await supabase.auth.signInAnonymously();
      if (error) throw error;
      if (data.user && mountedRef.current) setUser(data.user);
      return data.user;
    })().finally(() => {
      inFlightRef.current = null;
    });

    inFlightRef.current = request;
    return request;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    (async () => {
      try {
        await ensureAuth();
      } catch (error) {
        console.error("Error al iniciar sesión anónima:", error);
      } finally {
        if (!cancelled) setLoadingAuth(false);
      }
    })();

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!cancelled) setUser(session?.user || null);
    });

    return () => {
      cancelled = true;
      mountedRef.current = false;
      subscription.unsubscribe();
    };
  }, [ensureAuth]);

  const value = useMemo(() => ({ user, loadingAuth, ensureAuth }), [user, loadingAuth, ensureAuth]);

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = (): AuthContextValue => {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth debe usarse dentro de <AuthProvider>");
  return value;
};
