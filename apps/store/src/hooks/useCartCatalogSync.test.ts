import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useCartCatalogSync } from "./useCartCatalogSync";

const select = vi.hoisted(() => vi.fn());

vi.mock("../lib/supabase", () => ({ supabase: { from: () => ({ select }) } }));

const catalog = [{ id: "k", name: "Teclado", price: 200, description: null }];

function mount(sync: () => void, hasItems = true) {
  return renderHook(({ path, items }) => useCartCatalogSync(path, items, sync), {
    initialProps: { path: "/", items: hasItems },
  });
}

describe("useCartCatalogSync", () => {
  beforeEach(() => {
    select.mockReset();
    select.mockResolvedValue({ data: catalog, error: null });
  });

  it("consulta el catálogo al abrir y otra vez al cambiar de página", async () => {
    const sync = vi.fn();
    const { rerender } = mount(sync);
    await act(async () => {});
    expect(sync).toHaveBeenCalledWith(catalog);

    rerender({ path: "/checkout", items: true });
    await act(async () => {});
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("con el carrito vacío no consulta nada", async () => {
    mount(vi.fn(), false);
    await act(async () => {});
    expect(select).not.toHaveBeenCalled();
  });

  it("si el catálogo no se puede leer, no toca el carrito", async () => {
    select.mockResolvedValue({ data: null, error: { message: "sin red" } });
    const sync = vi.fn();
    mount(sync);
    await act(async () => {});
    expect(sync).not.toHaveBeenCalled();
  });

  it("cuando skip es true evita duplicar la consulta de productos", async () => {
    const sync = vi.fn();
    renderHook(() => useCartCatalogSync("/", true, sync, true));
    await act(async () => {});
    expect(select).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it("captura un rechazo de red sin unhandled rejection ni tocar el carrito", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    select.mockRejectedValueOnce(new Error("network down"));
    const sync = vi.fn();
    mount(sync);
    await act(async () => {});
    expect(sync).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});
