import { useCallback, useEffect, useRef, useState } from "react";
import { supabase, SUPABASE_ORIGIN } from "../lib/supabase";
import { cancelRefusalMessage, orderErrorMessage } from "../lib/orderErrors";
import { useAuth } from "../contexts/AuthContext";
import type { OrderStep } from "@nexus/domain";
import type { CartItem, CustomerInfo, Order } from "../types";

const INVOICE_URL_TTL_SECONDS = 60 * 10;
const ORDERS_PAGE_LIMIT = 50;
const REALTIME_DEBOUNCE_MS = 150;
const CHECKOUT_ORIGIN = "https://checkout.stripe.com";
const PAYMENT_NOT_STARTED = "Pedido creado, pero no se pudo iniciar el pago. Puedes pagarlo desde Mis Pedidos.";

export interface CreateOrderResult {
  error: { message: string } | null;
  order?: Order;
  warning?: string;
  /** El navegador se va a Stripe Checkout: no hay nada más que mostrar aquí. */
  redirecting?: boolean;
}

type CheckoutOutcome = "redirecting" | "paid" | "failed";

/** Solo se sigue una URL de Stripe Checkout: la respuesta no decide a dónde va el navegador. */
function isStripeCheckoutUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    return new URL(url).origin === CHECKOUT_ORIGIN;
  } catch {
    return false;
  }
}

/** Valida que la URL firmada de la factura apunte al origen de Supabase configurado (fail-closed). */
export function isSafeInvoiceUrl(url: unknown, expectedOrigin: string | null = SUPABASE_ORIGIN): url is string {
  if (typeof url !== "string" || !expectedOrigin) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    return parsed.origin === expectedOrigin;
  } catch {
    return false;
  }
}

/** Inicia el cobro: con Stripe redirige a Checkout; en modo de prueba el servidor ya lo confirma. */
async function startCheckout(orderId: string): Promise<CheckoutOutcome> {
  try {
    const { data, error } = await supabase.functions.invoke("create-checkout", { body: { order_id: orderId } });
    if (error || !data) return "failed";
    const body = data as { mode?: string; url?: unknown; result?: string };
    if (body.mode === "stripe") {
      if (!isStripeCheckoutUrl(body.url)) return "failed";
      window.location.assign(body.url);
      return "redirecting";
    }
    return body.mode === "fake" && body.result === "mark-paid" ? "paid" : "failed";
  } catch {
    return "failed";
  }
}

export type Orders = ReturnType<typeof useOrders>;

export function useOrders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [steps, setSteps] = useState<Record<string, OrderStep[]>>({});
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const isMounted = useRef(true);
  const ordersSeqRef = useRef(0);
  const stepsSeqRef = useRef(0);
  const orderIdsRef = useRef<string[]>([]);
  const { user, ensureAuth } = useAuth();
  const userId = user?.id ?? null;
  const [trackedUserId, setTrackedUserId] = useState<string | null>(userId);

  if (trackedUserId !== userId) {
    setTrackedUserId(userId);
    setOrders([]);
    setSteps({});
    setOrdersError(null);
  }

  const fetchSteps = useCallback(async (ids?: readonly string[], overrideUserId?: string) => {
    const activeUserId = overrideUserId ?? userId;
    if (!activeUserId) return;
    const targetIds = ids ?? orderIdsRef.current;
    const seq = ++stepsSeqRef.current;
    if (targetIds.length === 0) {
      setSteps({});
      return;
    }
    try {
      const { data, error } = await supabase
        .from("order_event_steps")
        .select("order_id, step")
        .in("order_id", [...targetIds]);
      if (!isMounted.current || seq !== stepsSeqRef.current) return;
      if (error) {
        console.error(error);
        return;
      }
      const grouped: Record<string, OrderStep[]> = {};
      for (const row of (data ?? []) as { order_id: string; step: OrderStep }[]) {
        (grouped[row.order_id] ??= []).push(row.step);
      }
      setSteps(grouped);
    } catch (error) {
      if (!isMounted.current || seq !== stepsSeqRef.current) return;
      console.error(error);
    }
  }, [userId]);

  const fetchOrders = useCallback(async (overrideUserId?: string) => {
    const activeUserId = overrideUserId ?? userId;
    if (!activeUserId) return;
    const seq = ++ordersSeqRef.current;

    try {
      const { data, error } = await supabase
        .from("orders")
        .select("*, shipments(status)")
        .order("created_at", { ascending: false })
        .limit(ORDERS_PAGE_LIMIT);

      if (!isMounted.current || seq !== ordersSeqRef.current) return;
      if (error) {
        console.error(error);
        setOrdersError("No pudimos cargar tus pedidos. Inténtalo de nuevo.");
        return;
      }
      setOrdersError(null);
      if (data) {
        const loaded = data as Order[];
        const ids = loaded.map((order) => order.id);
        orderIdsRef.current = ids;
        setOrders(loaded);
        void fetchSteps(ids, activeUserId);
      }
    } catch (error) {
      if (!isMounted.current || seq !== ordersSeqRef.current) return;
      console.error(error);
      setOrdersError("No pudimos cargar tus pedidos. Inténtalo de nuevo.");
    }
  }, [userId, fetchSteps]);

  useEffect(() => {
    isMounted.current = true;
    ordersSeqRef.current += 1;
    stepsSeqRef.current += 1;
    orderIdsRef.current = [];
    let cancelled = false;

    if (!userId) {
      return () => {
        cancelled = true;
        isMounted.current = false;
        ordersSeqRef.current += 1;
        stepsSeqRef.current += 1;
      };
    }

    void Promise.resolve().then(() => {
      if (cancelled) return;
      void fetchOrders();
    });

    let ordersTimer: ReturnType<typeof setTimeout> | undefined;
    let stepsTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleOrders = () => {
      clearTimeout(ordersTimer);
      ordersTimer = setTimeout(() => void fetchOrders(), REALTIME_DEBOUNCE_MS);
    };
    const scheduleSteps = () => {
      clearTimeout(stepsTimer);
      stepsTimer = setTimeout(() => void fetchSteps(), REALTIME_DEBOUNCE_MS);
    };

    const channel = supabase
      .channel(`public:orders:${userId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, scheduleOrders)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "order_event_steps" }, scheduleSteps)
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "shipments" }, scheduleOrders)
      .subscribe();

    return () => {
      cancelled = true;
      isMounted.current = false;
      ordersSeqRef.current += 1;
      stepsSeqRef.current += 1;
      clearTimeout(ordersTimer);
      clearTimeout(stepsTimer);
      void supabase.removeChannel(channel);
    };
  }, [userId, fetchOrders, fetchSteps]);

  /** El servidor calcula el total con el catálogo: solo se envían ids y cantidades. */
  const createOrder = useCallback(async (
    items: CartItem[],
    customerInfo: CustomerInfo,
  ): Promise<CreateOrderResult> => {
    if (!items || items.length === 0) {
      return { error: { message: "El carrito está vacío" } };
    }

    try {
      const activeUser = user ?? (await ensureAuth());
      if (!activeUser) {
        return { error: { message: "No se pudo iniciar sesión. Recarga la página e inténtalo de nuevo." } };
      }

      const { data: orderId, error: rpcError } = await supabase.rpc("place_order", {
        p_items: items.map((item) => ({ product_id: item.id, quantity: item.quantity })),
        p_customer_name: customerInfo.name,
        p_customer_email: customerInfo.email,
        p_shipping_address: customerInfo.address,
      });

      if (rpcError) {
        return { error: { message: orderErrorMessage(rpcError.message) } };
      }

      const checkout = await startCheckout(orderId as string);
      if (checkout === "redirecting") return { error: null, redirecting: true };

      const { data, error: readError } = await supabase
        .from("orders")
        .select("*")
        .eq("id", orderId as string)
        .single();

      await fetchOrders(activeUser.id);

      if (checkout === "failed") {
        return { error: null, warning: PAYMENT_NOT_STARTED, ...(data ? { order: data as Order } : {}) };
      }
      if (readError || !data) {
        return { error: null, warning: "Pedido creado, pero no se pudo leer su estado todavía." };
      }

      return { error: null, order: data as Order };
    } catch {
      return { error: { message: "No se pudo completar el pedido. Inténtalo de nuevo." } };
    }
  }, [user, ensureAuth, fetchOrders]);

  /** Pide al servidor que vuelva a procesar el pedido (solo el propietario). */
  const retryProcessOrder = useCallback(async (orderId: string) => {
    try {
      const { error } = await supabase.rpc("request_order_processing", { p_order_id: orderId });
      if (error) return { data: null, error: { message: orderErrorMessage(error.message) } };
      await fetchOrders();
      return { data: { requested: true }, error: null };
    } catch {
      return { data: null, error: { message: "No se pudo completar la operación. Inténtalo de nuevo." } };
    }
  }, [fetchOrders]);

  /** Reintenta el cobro de un pedido que se quedó sin pagar. */
  const payOrder = useCallback(async (orderId: string) => {
    try {
      const checkout = await startCheckout(orderId);
      if (checkout === "failed") return { error: { message: "No se pudo iniciar el pago. Inténtalo de nuevo." } };
      if (checkout === "redirecting") return { error: null, redirecting: true };
      if (checkout === "paid") await fetchOrders();
      return { error: null };
    } catch {
      return { error: { message: "No se pudo iniciar el pago. Inténtalo de nuevo." } };
    }
  }, [fetchOrders]);

  /** Cancela el pedido (solo el propietario); si ya estaba pagado, el servidor encola el reembolso. */
  const cancelOrder = useCallback(async (orderId: string) => {
    try {
      const { data, error } = await supabase.rpc("request_order_cancellation", { p_order_id: orderId });
      if (error) return { error: { message: orderErrorMessage(error.message) } };
      const decision = String(data);
      const refusal = cancelRefusalMessage(decision);
      if (refusal) return { error: { message: refusal } };
      await fetchOrders();
      return { error: null, result: decision };
    } catch {
      return { error: { message: "No se pudo completar la operación. Inténtalo de nuevo." } };
    }
  }, [fetchOrders]);

  /** Abre la factura con una URL firmada de corta duración y origen verificado. */
  const openInvoice = useCallback(async (order: Order): Promise<{ error: { message: string } | null }> => {
    if (!order.invoice_path) return { error: null };
    const popup = window.open("", "_blank");
    if (popup) popup.opener = null;
    try {
      const { data, error } = await supabase.storage
        .from("invoices")
        .createSignedUrl(order.invoice_path, INVOICE_URL_TTL_SECONDS);
      if (error || !data || !isSafeInvoiceUrl(data.signedUrl)) {
        popup?.close();
        if (error) console.error("No se pudo firmar la factura:", error);
        return { error: { message: "No se pudo abrir la factura. Inténtalo de nuevo." } };
      }
      if (popup) {
        popup.location.replace(data.signedUrl);
      } else {
        window.open(data.signedUrl, "_blank", "noopener,noreferrer");
      }
      return { error: null };
    } catch (error) {
      popup?.close();
      console.error("No se pudo firmar la factura:", error);
      return { error: { message: "No se pudo abrir la factura. Inténtalo de nuevo." } };
    }
  }, []);

  return { orders, steps, ordersError, fetchOrders, createOrder, retryProcessOrder, payOrder, cancelOrder, openInvoice };
}
