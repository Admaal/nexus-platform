import { useEffect } from "react";
import { supabase } from "../lib/supabase";
import type { Product } from "../types";

/** Pone al día el carrito guardado al abrir la tienda y en cada cambio de página. */
export function useCartCatalogSync(
  pathname: string,
  hasItems: boolean,
  syncWithCatalog: (catalog: Product[]) => void,
  skip = false,
) {
  useEffect(() => {
    if (!hasItems || skip) return;
    let cancelled = false;

    void (async () => {
      try {
        const { data, error } = await supabase.from("products").select("*");
        // Sin catálogo se deja el carrito como está: el total lo decide el servidor.
        if (!cancelled && !error && data) syncWithCatalog(data as Product[]);
      } catch (err) {
        // Sin conexión se mantiene el carrito en memoria; el servidor recalcula el total al pedir.
        console.error("Error al sincronizar el carrito con el catálogo:", err);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pathname, hasItems, syncWithCatalog, skip]);
}
