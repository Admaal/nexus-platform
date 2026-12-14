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

function loadTurnstile(): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  return new Promise((resolve, reject) => {
    let script = document.querySelector<HTMLScriptElement>(`script[src="${SCRIPT_SRC}"]`);
    if (!script) {
      script = document.createElement("script");
      script.src = SCRIPT_SRC;
      script.async = true;
      document.head.appendChild(script);
    }
    script.addEventListener("load", () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile"))));
    script.addEventListener("error", () => reject(new Error("turnstile")));
  });
}

export interface TurnstileHandle {
  /** Token de un solo uso, o null si no hay sitekey o el reto falla. */
  getToken(): Promise<string | null>;
}

export const TurnstileWidget = forwardRef<TurnstileHandle, { siteKey: string }>(function TurnstileWidget({ siteKey }, ref) {
  const container = useRef<HTMLDivElement>(null);
  const widget = useRef<{ api: TurnstileApi; id: string } | null>(null);
  const waiting = useRef<((token: string | null) => void) | null>(null);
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
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (widget.current) widget.current.api.remove(widget.current.id);
      widget.current = null;
    };
  }, [siteKey]);

  useImperativeHandle(ref, () => ({
    async getToken() {
      if (!siteKey) return null;
      await ready.current;
      const current = widget.current;
      if (!current) return null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const token = await new Promise<string | null>((resolve) => {
        waiting.current = resolve;
        timer = setTimeout(() => {
          if (waiting.current === resolve) waiting.current = null;
          resolve(null);
        }, TURNSTILE_TIMEOUT_MS);
        current.api.execute(current.id);
      });
      clearTimeout(timer);
      // Un token vale una vez: se prepara el siguiente.
      current.api.reset(current.id);
      return token;
    },
  }), [siteKey]);

  return <div ref={container} className="support-turnstile" />;
});
