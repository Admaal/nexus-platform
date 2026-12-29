import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "./components/ui/ErrorBoundary";
import { validateEnv } from "./lib/supabase";
import { AppRoutes } from "./App";

vi.mock("./contexts/AuthContext", () => ({
  useAuth: () => ({ user: null, loadingAuth: false, ensureAuth: vi.fn() }),
}));

vi.mock("./hooks/useProducts", () => ({
  useProducts: () => ({ products: [], loading: false, error: null, reload: vi.fn() }),
}));

function LocationSpy({ onChange }: { onChange: (search: string) => void }) {
  const { search } = useLocation();
  onChange(search);
  return null;
}

describe("ErrorBoundary, validateEnv y rutas de App", () => {
  it("ErrorBoundary captura errores de render y muestra un landmark <main> con botón de recarga", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Boom(): never {
      throw new Error("boom");
    }
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Recargar/i })).toBeInTheDocument();
    errSpy.mockRestore();
  });

  it("validateEnv valida URL http(s) y clave anon no vacía", () => {
    expect(() => validateEnv({ VITE_SUPABASE_URL: "https://abc.supabase.co", VITE_SUPABASE_ANON_KEY: "anon-key" })).not.toThrow();
    expect(() => validateEnv({ VITE_SUPABASE_URL: "ftp://bad", VITE_SUPABASE_ANON_KEY: "anon-key" })).toThrow();
    expect(() => validateEnv({ VITE_SUPABASE_URL: "https://abc.supabase.co", VITE_SUPABASE_ANON_KEY: "  " })).toThrow();
  });

  it("renderiza página 404 con enlace a la tienda para rutas desconocidas", () => {
    render(
      <MemoryRouter initialEntries={["/ruta-inexistente"]}>
        <AppRoutes />
      </MemoryRouter>,
    );
    expect(screen.getByRole("heading", { level: 1, name: /Página no encontrada/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Volver a la tienda/i })).toHaveAttribute("href", "/");
  });

  it("abre el panel de pedidos al volver de Stripe (?paid=...) y limpia el parámetro de la URL", async () => {
    let lastSearch = "";
    render(
      <MemoryRouter initialEntries={["/?paid=ord-123"]}>
        <AppRoutes />
        <LocationSpy onChange={(s) => { lastSearch = s; }} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("dialog", { name: "Mis pedidos" })).toBeInTheDocument();
    await waitFor(() => expect(lastSearch).toBe(""));
  });

  it("actualiza document.title según la ruta activa (STORE-B4)", async () => {
    const { unmount } = render(
      <MemoryRouter initialEntries={["/"]}>
        <AppRoutes />
      </MemoryRouter>,
    );
    expect(document.title).toBe("Nexus Commerce | Equipamiento Premium");
    unmount();

    const checkout = render(
      <MemoryRouter initialEntries={["/checkout"]}>
        <AppRoutes />
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.title).toBe("Finalizar compra | Nexus Commerce"));
    checkout.unmount();

    render(
      <MemoryRouter initialEntries={["/desconocida"]}>
        <AppRoutes />
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.title).toBe("Página no encontrada | Nexus Commerce"));
  });
});
