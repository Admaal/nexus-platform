import { createRef, type RefObject } from "react";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TURNSTILE_LOAD_TIMEOUT_MS, TURNSTILE_TIMEOUT_MS, TurnstileWidget, type TurnstileHandle } from "./TurnstileWidget";

type Options = {
  sitekey: string;
  callback: (token: string) => void;
  "error-callback": (code?: string) => unknown;
  "timeout-callback"?: () => void;
  execution?: string;
  appearance?: string;
};

function fakeTurnstile(onExecute?: (o: Options) => void) {
  let options: Options | undefined;
  const api = {
    render: vi.fn((_el: HTMLElement, o: Options) => {
      options = o;
      return "w1";
    }),
    execute: vi.fn(() => (onExecute && options ? onExecute(options) : options?.callback("tok-123"))),
    reset: vi.fn(),
    remove: vi.fn(),
  };
  return { api, options: () => options };
}

function getToken(ref: RefObject<TurnstileHandle | null>): Promise<string | null> {
  if (!ref.current) throw new Error("TurnstileHandle no montado");
  return ref.current.getToken();
}

describe("TurnstileWidget", () => {
  afterEach(() => {
    delete (window as { turnstile?: unknown }).turnstile;
  });

  it("se pinta solo cuando hace falta interacción y da un token de un solo uso al pedirlo", async () => {
    const { api, options } = fakeTurnstile();
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="1x00000000000000000000AA" />);

    await expect(getToken(ref)).resolves.toBe("tok-123");
    expect(options()).toMatchObject({ sitekey: "1x00000000000000000000AA", execution: "execute", appearance: "interaction-only" });
    expect(api.reset).toHaveBeenCalledWith("w1");
  });

  it("sin sitekey no carga nada y no da token", async () => {
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="" />);

    await expect(getToken(ref)).resolves.toBeNull();
    expect(document.querySelector('script[src*="challenges.cloudflare.com"]')).toBeNull();
  });

  it("un error pasajero no corta el reto: Turnstile reintenta y el token que llega después se entrega", async () => {
    let handled: unknown;
    const { api } = fakeTurnstile((o) => {
      handled = o["error-callback"]("300030");
      o.callback("tok-tras-reintento");
    });
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

    await expect(getToken(ref)).resolves.toBe("tok-tras-reintento");
    expect(handled).toBe(true);
  });

  it("si el reto interactivo caduca sin resolverse, da null en vez de quedarse esperando", async () => {
    const { api } = fakeTurnstile((o) => o["timeout-callback"]?.());
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

    await expect(getToken(ref)).resolves.toBeNull();
  });

  it("un error que no se arregla reintentando (dominio no autorizado) da null", async () => {
    const { api } = fakeTurnstile((o) => void o["error-callback"]("110200"));
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

    await expect(getToken(ref)).resolves.toBeNull();
  });

  it("tras tres errores seguidos se rinde y da null", async () => {
    const { api } = fakeTurnstile((o) => {
      o["error-callback"]("300030");
      o["error-callback"]("300030");
      o["error-callback"]("300030");
    });
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

    await expect(getToken(ref)).resolves.toBeNull();
  });

  it("si Cloudflare no da token ni error a tiempo, se rinde con null y prepara un reto nuevo", async () => {
    vi.useFakeTimers();
    try {
      const { api } = fakeTurnstile(() => undefined);
      (window as { turnstile?: unknown }).turnstile = api;
      const ref = createRef<TurnstileHandle>();
      render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

      const token = getToken(ref);
      await vi.advanceTimersByTimeAsync(TURNSTILE_TIMEOUT_MS);

      await expect(token).resolves.toBeNull();
      expect(api.reset).toHaveBeenCalledWith("w1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("al desmontar mientras espera token resuelve a null y no llama a reset sobre un widget eliminado", async () => {
    const { api } = fakeTurnstile(() => undefined);
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    const { unmount } = render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

    const pending = getToken(ref);
    await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));
    unmount();

    await expect(pending).resolves.toBeNull();
    expect(api.remove).toHaveBeenCalledWith("w1");
    expect(api.reset).not.toHaveBeenCalled();
  });

  it("deduplica llamadas concurrentes a getToken ejecutando el reto una sola vez", async () => {
    let finish!: (token: string) => void;
    const { api } = fakeTurnstile((o) => {
      finish = o.callback;
    });
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

    const p1 = getToken(ref);
    const p2 = getToken(ref);
    await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));

    finish("tok-unico");
    await expect(p1).resolves.toBe("tok-unico");
    await expect(p2).resolves.toBe("tok-unico");
    expect(api.execute).toHaveBeenCalledTimes(1);
  });

  it("si el script de Turnstile no carga en TURNSTILE_LOAD_TIMEOUT_MS resuelve null sin colgar", async () => {
    vi.useFakeTimers();
    try {
      const ref = createRef<TurnstileHandle>();
      render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);
      const tokenPromise = getToken(ref);
      await vi.advanceTimersByTimeAsync(TURNSTILE_LOAD_TIMEOUT_MS + 100);
      await expect(tokenPromise).resolves.toBeNull();
    } finally {
      document.querySelectorAll('script[src*="challenges.cloudflare.com"]').forEach((el) => el.remove());
      vi.useRealTimers();
    }
  });

  it("captura excepciones en api.execute, api.reset y api.remove sin rechazos no capturados", async () => {
    const { api } = fakeTurnstile();
    api.execute.mockImplementation(() => {
      throw new Error("execute boom");
    });
    api.reset.mockImplementation(() => {
      throw new Error("reset boom");
    });
    api.remove.mockImplementation(() => {
      throw new Error("remove boom");
    });
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    const { unmount } = render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

    await expect(getToken(ref)).resolves.toBeNull();
    expect(() => unmount()).not.toThrow();
  });

  it("reintenta cargar el script en getToken tras un fallo inicial de carga (STORE-A2)", async () => {
    try {
      const ref = createRef<TurnstileHandle>();
      render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

      const firstScript = document.querySelector<HTMLScriptElement>('script[src*="challenges.cloudflare.com"]');
      expect(firstScript).not.toBeNull();
      firstScript?.dispatchEvent(new Event("error"));

      await expect(getToken(ref)).resolves.toBeNull();

      const { api } = fakeTurnstile();
      const retryPromise = getToken(ref);
      const secondScript = document.querySelector<HTMLScriptElement>('script[src*="challenges.cloudflare.com"]');
      expect(secondScript).not.toBeNull();
      (window as { turnstile?: unknown }).turnstile = api;
      secondScript?.dispatchEvent(new Event("load"));

      await expect(retryPromise).resolves.toBe("tok-123");
    } finally {
      document.querySelectorAll('script[src*="challenges.cloudflare.com"]').forEach((el) => el.remove());
    }
  });

  it("cancel() resuelve a null un getToken pendiente y resetea el widget (STORE-M1)", async () => {
    const { api } = fakeTurnstile(() => undefined);
    (window as { turnstile?: unknown }).turnstile = api;
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="0x4AAA" />);

    const pending = getToken(ref);
    await vi.waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));

    ref.current?.cancel();

    await expect(pending).resolves.toBeNull();
    expect(api.reset).toHaveBeenCalledWith("w1");
  });
});
