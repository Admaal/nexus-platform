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

function loadCart(): CartItem[] {
  try {
    const rawData = localStorage.getItem(CART_KEY);
    if (!rawData) return [];

    const parsed: unknown = JSON.parse(rawData);
    // Si el JSON no es un array (p. ej. contenido manipulado) caemos al carrito vacío.
    return Array.isArray(parsed) ? (parsed as CartItem[]) : [];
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
    localStorage.setItem(CART_KEY, JSON.stringify(items));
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
