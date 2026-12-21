import { useCallback, useEffect, useState } from "react";
import {
  addToCart,
  cartItemCount,
  cartTotalCents,
  refreshCart,
  removeFromCart,
  updateQuantity as setLineQuantity,
} from "@nexus/domain";
import type { CartItem, Product } from "../types";

export const CART_KEY = "nexus_cart";

function isValidCartItem(value: unknown): value is CartItem {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    item.id.trim().length > 0 &&
    typeof item.name === "string" &&
    item.name.trim().length > 0 &&
    typeof item.price === "number" &&
    Number.isFinite(item.price) &&
    item.price > 0 &&
    typeof item.quantity === "number" &&
    Number.isInteger(item.quantity) &&
    item.quantity >= 1 &&
    (item.description === null || typeof item.description === "string")
  );
}

function loadCart(): CartItem[] {
  try {
    const rawData = localStorage.getItem(CART_KEY);
    if (!rawData) return [];

    const parsed: unknown = JSON.parse(rawData);
    // Si el JSON no es un array o contiene ítems corruptos, filtramos solo los válidos.
    return Array.isArray(parsed) ? parsed.filter(isValidCartItem) : [];
  } catch {
    return [];
  }
}

function changeNotice(repriced: CartItem[], removed: CartItem[]): string | null {
  const names = (lines: CartItem[]) => lines.map((line) => line.name).join(", ");
  const parts: string[] = [];
  if (repriced.length > 0) parts.push(`Ha cambiado el precio de ${names(repriced)}.`);
  if (removed.length > 0) parts.push(`Ya no está disponible: ${names(removed)}.`);
  return parts.length > 0 ? parts.join(" ") : null;
}

export type Cart = ReturnType<typeof useCart>;

export function useCart() {
  // Líneas y aviso en un solo estado: la sincronización cambia ambos a la vez.
  const [{ items, notice }, setCart] = useState(() => ({ items: loadCart(), notice: null as string | null }));

  useEffect(() => {
    try {
      localStorage.setItem(CART_KEY, JSON.stringify(items));
    } catch {
      // Modo privado o cuota agotada: el carrito sigue vivo en memoria.
    }
  }, [items]);

  const setItems = useCallback((change: (prev: CartItem[]) => CartItem[]) => {
    setCart((prev) => ({ ...prev, items: change(prev.items) }));
  }, []);

  const addItem = useCallback((product: Product) => {
    setItems((prev) => addToCart(prev, product));
  }, [setItems]);

  const removeItem = useCallback((id: string) => {
    setItems((prev) => removeFromCart(prev, id));
  }, [setItems]);

  const updateQuantity = useCallback((id: string, quantity: number) => {
    setItems((prev) => setLineQuantity(prev, id, quantity));
  }, [setItems]);

  const clearCart = useCallback(() => setCart({ items: [], notice: null }), []);

  const syncWithCatalog = useCallback((catalog: Product[]) => {
    // Un catálogo vacío es más probable que sea un fallo que una tienda sin productos.
    if (catalog.length === 0) return;
    setCart((prev) => {
      const next = refreshCart(prev.items, catalog);
      if (next.items === prev.items) return prev;
      return { items: next.items, notice: changeNotice(next.repriced, next.removed) ?? prev.notice };
    });
  }, []);

  const itemCount = cartItemCount(items);
  const total = cartTotalCents(items) / 100;

  return { items, itemCount, total, notice, addItem, removeItem, updateQuantity, clearCart, syncWithCatalog };
}
