import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";

// Cloudflare Turnstile en modo explícito (ADR 0014): el script solo se carga con el panel abierto,
// el reto se ejecuta al enviar el primer mensaje de un chat y solo se ve si hace falta interacción.
// Turnstile reintenta solo tras un error pasajero (retry «auto»), así que un error no termina el reto:
// solo se abandona con un error que no se arregla reintentando, tras varios seguidos o si caduca.

/** Errores de configuración o de reloj: reintentar no los arregla (110xxx salvo los timeouts, 200100). */
function isFatal(code: string | undefined): boolean {
  if (!code) return false;
  if (code === "110600" || code === "110620") return false;
  return code.startsWith("110") || code === "200100";
}

const MAX_ERRORS = 3;

/** Si Cloudflare no da token ni se rinde en este tiempo (rechazo visible que reintenta sin fin), se abandona. */
export const TURNSTILE_TIMEOUT_MS = 45_000;
/** Tiempo máximo para cargar el script externo de Turnstile antes de desistir. */
export const TURNSTILE_LOAD_TIMEOUT_MS = 15_000;

interface TurnstileOptions {
  sitekey: string;
  execution: "execute";
  appearance: "interaction-only";
  callback: (token: string) => void;
  "error-callback": (code?: string) => boolean;
  "timeout-callback": () => void;
}

interface TurnstileApi {
  render(container: HTMLElement, options: TurnstileOptions): string;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    let script = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_SRC}"]`);
    if (script && script.dataset.turnstileError === "true") {
      script.remove();
      script = null;
    }
    if (!script) {
      script = document.createElement("script");
      script.src = SCRIPT_SRC;
      script.async = true;
      document.head.appendChild(script);
    }
    const target = script;
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      target.removeEventListener("load", onLoad);
      target.removeEventListener("error", onError);
      cb();
    };
    const onLoad = () => {
      finish(() => {
        if (window.turnstile) resolve(window.turnstile);
        else {
          target.dataset.turnstileError = "true";
          reject(new Error("turnstile"));
        }
      });
    };
    const onError = () => {
      finish(() => {
        target.dataset.turnstileError = "true";
        reject(new Error("turnstile"));
      });
    };
    const timer = setTimeout(() => {
      finish(() => {
        target.dataset.turnstileError = "true";
        reject(new Error("turnstile-load-timeout"));
      });
    }, TURNSTILE_LOAD_TIMEOUT_MS);
    target.addEventListener("load", onLoad, { once: true });
    target.addEventListener("error", onError, { once: true });
  }).catch((err) => {
    scriptPromise = null;
    throw err;
  });
  return scriptPromise;
}

export interface TurnstileHandle {
  /** Token de un solo uso, o null si no hay sitekey o el reto falla. */
  getToken(): Promise<string | null>;
}

export const TurnstileWidget = forwardRef<TurnstileHandle, { siteKey: string }>(function TurnstileWidget({ siteKey }, ref) {
  const container = useRef<HTMLDivElement>(null);
  const widget = useRef<{ api: TurnstileApi; id: string } | null>(null);
  const waiting = useRef<((token: string | null) => void) | null>(null);
  const inFlight = useRef<Promise<string | null> | null>(null);
  const ready = useRef<Promise<void> | null>(null);

  useEffect(() => {
    if (!siteKey || !container.current) return undefined;
    const el = container.current;
    let cancelled = false;
    let errors = 0;
    const settle = (token: string | null) => {
      errors = 0;
      waiting.current?.(token);
      waiting.current = null;
    };
    ready.current = loadTurnstile()
      .then((api) => {
        if (cancelled) return;
        try {
          const id = api.render(el, {
            sitekey: siteKey,
            execution: "execute",
            appearance: "interaction-only",
            callback: (token) => settle(token),
            "error-callback": (code) => {
              errors += 1;
              if (isFatal(code) || errors >= MAX_ERRORS) settle(null);
              return true;
            },
            "timeout-callback": () => settle(null),
          });
          widget.current = { api, id };
        } catch {
          widget.current = null;
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      settle(null);
      const current = widget.current;
      widget.current = null;
      if (current) {
        try {
          current.api.remove(current.id);
        } catch {
          // El script puede haber fallado o el DOM ya no existir al desmontar.
        }
      }
    };
  }, [siteKey]);

  useImperativeHandle(ref, () => ({
    getToken() {
      if (!siteKey) return Promise.resolve(null);
      if (inFlight.current) return inFlight.current;

      const request = (async () => {
        await ready.current;
        const current = widget.current;
        if (!current) return null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let token: string | null;
        try {
          token = await new Promise<string | null>((resolve) => {
            waiting.current = resolve;
            timer = setTimeout(() => {
              if (waiting.current === resolve) waiting.current = null;
              resolve(null);
            }, TURNSTILE_TIMEOUT_MS);
            try {
              current.api.execute(current.id);
            } catch {
              if (waiting.current === resolve) waiting.current = null;
              resolve(null);
            }
          });
        } finally {
          clearTimeout(timer);
        }
        // Un token vale una vez: se prepara el siguiente solo si el widget sigue montado.
        if (widget.current === current) {
          try {
            current.api.reset(current.id);
          } catch {
            // Si Turnstile falla al resetear, devolvemos igualmente el token ya obtenido (o null).
          }
        }
        return token;
      })().finally(() => {
        inFlight.current = null;
      });

      inFlight.current = request;
      return request;
    },
  }), [siteKey]);

  return <div ref={container} className="support-turnstile" />;
});
