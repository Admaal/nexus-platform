// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError } from "./lib/env";
import { ErrorBoundary, FleetRoot } from "./Root";

function Boom({ error }: { error: Error }): never {
  throw error;
}

describe("ErrorBoundary y FleetRoot", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("ErrorBoundary captura ConfigError lanzado por validateEnv() dentro del árbol", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const validate = () => {
      throw new ConfigError("Faltan variables requeridas: VITE_SUPABASE_URL");
    };

    render(<FleetRoot validate={validate} pathname="/" />);

    expect(screen.getByRole("heading", { name: "Error de configuración" })).toBeTruthy();
    expect(screen.getByText(/VITE_SUPABASE_URL/)).toBeTruthy();
  });

  it("ErrorBoundary oculta detalles técnicos crudos en errores genéricos de runtime", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    render(
      <ErrorBoundary>
        <Boom error={new Error("detalle interno sensible de pila")} />
      </ErrorBoundary>,
    );

    expect(screen.getByRole("main")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Error inesperado" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Recargar/i })).toBeTruthy();
    expect(screen.queryByText(/detalle interno sensible de pila/)).toBeNull();
  });
});
