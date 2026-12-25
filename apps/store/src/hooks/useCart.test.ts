import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CART_KEY, useCart } from "./useCart";
import type { Product } from "../types";

const keyboard: Product = { id: "k", name: "Teclado", price: 189.5, description: null };
const mouse: Product = { id: "m", name: "Ratón", price: 95, description: null };

describe("useCart", () => {
  it("empieza vacío", () => {
    const { result } = renderHook(() => useCart());
    expect(result.current.items).toEqual([]);
    expect(result.current.itemCount).toBe(0);
    expect(result.current.total).toBe(0);
  });

  it("acumula cantidades y calcula total y número de unidades", () => {
    const { result } = renderHook(() => useCart());

    act(() => {
      result.current.addItem(keyboard);
      result.current.addItem(keyboard);
      result.current.addItem(mouse);
    });

    expect(result.current.itemCount).toBe(3);
    expect(result.current.total).toBe(474);
    expect(result.current.items.map((i) => [i.id, i.quantity])).toEqual([["k", 2], ["m", 1]]);
  });

  it("cambia cantidades, ignora valores no válidos y elimina líneas", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.addItem(keyboard));

    act(() => result.current.updateQuantity("k", 4));
    expect(result.current.itemCount).toBe(4);

    act(() => result.current.updateQuantity("k", 0));
    expect(result.current.itemCount).toBe(4);

    act(() => result.current.removeItem("k"));
    expect(result.current.items).toEqual([]);
  });

  it("persiste el carrito en localStorage y lo recupera al montar", () => {
    const first = renderHook(() => useCart());
    act(() => first.result.current.addItem(mouse));
    expect(JSON.parse(localStorage.getItem(CART_KEY) ?? "[]")).toHaveLength(1);
    first.unmount();

    const second = renderHook(() => useCart());
    expect(second.result.current.items[0]?.id).toBe("m");
  });

  it("ignora un carrito guardado corrupto o con forma inesperada", () => {
    localStorage.setItem(CART_KEY, "{no es json");
    expect(renderHook(() => useCart()).result.current.items).toEqual([]);

    localStorage.setItem(CART_KEY, JSON.stringify({ items: "inyectado" }));
    expect(renderHook(() => useCart()).result.current.items).toEqual([]);
  });

  it("vacía el carrito", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.addItem(keyboard));
    act(() => result.current.clearCart());
    expect(result.current.items).toEqual([]);
  });

  it("toma los precios del catálogo, quita lo retirado, lo guarda y avisa", () => {
    const { result } = renderHook(() => useCart());
    act(() => {
      result.current.addItem(keyboard);
      result.current.addItem(mouse);
    });

    act(() => result.current.syncWithCatalog([{ ...keyboard, price: 200 }]));

    expect(result.current.total).toBe(200);
    expect(result.current.items.map((i) => i.id)).toEqual(["k"]);
    expect(JSON.parse(localStorage.getItem(CART_KEY) ?? "[]")).toEqual([{ ...keyboard, price: 200, quantity: 1 }]);
    expect(result.current.notice).toBe("Ha cambiado el precio de Teclado. Ya no está disponible: Ratón.");
  });

  it("sin cambios de precio ni retirados no avisa, y vaciar quita el aviso", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.addItem(keyboard));
    act(() => result.current.syncWithCatalog([keyboard, mouse]));
    expect(result.current.notice).toBeNull();

    act(() => result.current.syncWithCatalog([{ ...keyboard, price: 200 }]));
    act(() => result.current.syncWithCatalog([{ ...keyboard, price: 200 }]));
    expect(result.current.notice).toBe("Ha cambiado el precio de Teclado.");

    act(() => result.current.clearCart());
    expect(result.current.notice).toBeNull();
  });

  it("un catálogo vacío no borra el carrito", () => {
    const { result } = renderHook(() => useCart());
    act(() => result.current.addItem(keyboard));

    act(() => result.current.syncWithCatalog([]));

    expect(result.current.items).toHaveLength(1);
    expect(result.current.notice).toBeNull();
  });

  it("descarta ítems corruptos dentro de un array guardado en localStorage y conserva los válidos", () => {
    localStorage.setItem(
      CART_KEY,
      JSON.stringify([
        { id: "k", name: "Teclado", price: 189.5, description: null, quantity: 2 },
        null,
        { id: "", name: "Vacío", price: 10, description: null, quantity: 1 },
        { id: "bad-price", name: "Malo", price: -5, description: null, quantity: 1 },
        { id: "bad-qty", name: "Decimal", price: 10, description: null, quantity: 1.5 },
        { id: "bad-name", name: 123, price: 10, description: null, quantity: 1 },
      ]),
    );

    const { result } = renderHook(() => useCart());
    expect(result.current.items).toEqual([
      { id: "k", name: "Teclado", price: 189.5, description: null, quantity: 2 },
    ]);
  });

  it("no rompe si localStorage.setItem lanza QuotaExceededError", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });
    try {
      const { result } = renderHook(() => useCart());
      expect(() => act(() => result.current.addItem(keyboard))).not.toThrow();
      expect(result.current.items).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("al cargar de localStorage deduplica por id, acota cantidad/líneas, proyecta campos y permite descartar notice", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      id: `p-${i}`,
      name: `Prod ${i}`,
      price: 10,
      description: null,
      quantity: i === 0 ? 500 : 1,
      extraInjected: "evil",
    }));
    many.push({ id: "p-1", name: "Duplicado", price: 10, description: null, quantity: 3, extraInjected: "x" });
    localStorage.setItem(CART_KEY, JSON.stringify(many));

    const { result } = renderHook(() => useCart());
    expect(result.current.items.length).toBeLessThanOrEqual(20);
    expect(result.current.items.find((i) => i.id === "p-0")).toBeUndefined();
    expect(result.current.items.filter((i) => i.id === "p-1")).toHaveLength(1);
    expect(result.current.items[0]).not.toHaveProperty("extraInjected");

    act(() => result.current.syncWithCatalog([{ id: "p-1", name: "Prod 1", price: 99, description: null }]));
    expect(result.current.notice).not.toBeNull();
    act(() => result.current.dismissNotice());
    expect(result.current.notice).toBeNull();
  });
});
