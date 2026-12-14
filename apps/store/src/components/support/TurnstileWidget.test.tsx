import { createRef } from "react";
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnstileWidget, type TurnstileHandle } from "./TurnstileWidget";

type Options = { sitekey: string; callback: (token: string) => void; execution?: string; appearance?: string };

function fakeTurnstile() {
  let options: Options | undefined;
  const api = {
    render: vi.fn((_el: HTMLElement, o: Options) => {
      options = o;
      return "w1";
    }),
    execute: vi.fn(() => options?.callback("tok-123")),
    reset: vi.fn(),
    remove: vi.fn(),
  };
  return { api, options: () => options };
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

    await expect(ref.current!.getToken()).resolves.toBe("tok-123");
    expect(options()).toMatchObject({ sitekey: "1x00000000000000000000AA", execution: "execute", appearance: "interaction-only" });
    expect(api.reset).toHaveBeenCalledWith("w1");
  });

  it("sin sitekey no carga nada y no da token", async () => {
    const ref = createRef<TurnstileHandle>();
    render(<TurnstileWidget ref={ref} siteKey="" />);

    await expect(ref.current!.getToken()).resolves.toBeNull();
    expect(document.querySelector('script[src*="challenges.cloudflare.com"]')).toBeNull();
  });
});
