import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "../lib/supabase";
import { cancelRefusalMessage, orderErrorMessage } from "../lib/orderErrors";
import { useAuth } from "../contexts/AuthContext";
import type { OrderStep } from "@nexus/domain";
import type { CartItem, CustomerInfo, Order } from "../types";

const INVOICE_URL_TTL_SECONDS = 60 * 10;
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

/** Inicia el cobro: con Stripe redirige a Checkout; en modo de prueba el servidor ya lo confirma. */
async function startCheckout(orderId: string): Promise<CheckoutOutcome> {
  const { data, error } = await supabase.functions.invoke("create-checkout", { body: { order_id: orderId } });
  if (error || !data) return "failed";
  const body = data as { mode?: string; url?: unknown; result?: string };
  if (body.mode === "stripe") {
    if (!isStripeCheckoutUrl(body.url)) return "failed";
    window.location.assign(body.url);
    return "redirecting";
  }
  return body.mode === "fake" && body.result === "mark-paid" ? "paid" : "failed";
}

export type Orders = ReturnType<typeof useOrders>;

export function useOrders() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [steps, setSteps] = useState<Record<string, OrderStep[]>>({});
  const [loading, setLoading] = useState(false);
  const isMounted = useRef(true);
  const ordersSeqRef = useRef(0);
  const stepsSeqRef = useRef(0);
  const { user, ensureAuth } = useAuth();

  const fetchOrders = useCallback(async () => {
    if (!user) return;
    const seq = ++ordersSeqRef.current;

    const { data, error } = await supabase
      .from("orders")
      .select("*, shipments(status)")
      .order("created_at", { ascending: false });

    // Cliente sin tipos generados: el esquema de `orders` está descrito en ../types.
    if (data && isMounted.current && seq === ordersSeqRef.current) setOrders(data as Order[]);
    if (error) console.error(error);
  }, [user]);

  const fetchSteps = useCallback(async () => {
    if (!user) return;
    const seq = ++stepsSeqRef.current;
    const { data, error } = await supabase.from("order_event_steps").select("order_id, step");
    if (error) {
      console.error(error);
      return;
    }
    if (!isMounted.current || seq !== stepsSeqRef.current) return;
    const grouped: Record<string, OrderStep[]> = {};
    for (const row of (data ?? []) as { order_id: string; step: OrderStep }[]) {
      (grouped[row.order_id] ??= []).push(row.step);
    }
    setSteps(grouped);
  }, [user]);

  useEffect(() => {
    isMounted.current = true;

    if (user) {
      void fetchOrders();
      void fetchSteps();

      const channel = supabase
        .channel("public:orders")
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "orders" },
          () => void fetchOrders()
        )
        .on(
          "postgres_changes",
          { event: "INSERT", schema: "public", table: "order_event_steps" },
          () => void fetchSteps()
        )
        .subscribe();

      const shipmentsChannel = supabase
        .channel("public:shipments")
        .on(
          "postgres_changes",
          { event: "UPDATE", schema: "public", table: "shipments" },
          () => void fetchOrders()
        )
        .subscribe();

      return () => {
        isMounted.current = false;
        void supabase.removeChannel(channel);
        void supabase.removeChannel(shipmentsChannel);
      };
    }

    return () => {
      isMounted.current = false;
    };
  }, [user, fetchOrders, fetchSteps]);

  /** El servidor calcula el total con el catálogo: solo se envían ids y cantidades. */
  const createOrder = useCallback(async (
    items: CartItem[],
    customerInfo: CustomerInfo,
  ): Promise<CreateOrderResult> => {
    if (!items || items.length === 0) {
      return { error: { message: "El carrito está vacío" } };
    }

    setLoading(true);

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

      await fetchOrders();

      if (checkout === "failed") {
        return { error: null, warning: PAYMENT_NOT_STARTED, ...(data ? { order: data as Order } : {}) };
      }
      if (readError || !data) {
        return { error: null, warning: "Pedido creado, pero no se pudo leer su estado todavía." };
      }

      return { error: null, order: data as Order };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Error desconocido";
      return { error: { message } };
    } finally {
      if (isMounted.current) setLoading(false);
    }
  }, [user, ensureAuth, fetchOrders]);

  /** Pide al servidor que vuelva a procesar el pedido (solo el propietario). */
  const retryProcessOrder = useCallback(async (orderId: string) => {
    const { error } = await supabase.rpc("request_order_processing", { p_order_id: orderId });
    if (error) return { data: null, error: { message: orderErrorMessage(error.message) } };
    await fetchOrders();
    return { data: { requested: true }, error: null };
  }, [fetchOrders]);

  /** Reintenta el cobro de un pedido que se quedó sin pagar. */
  const payOrder = useCallback(async (orderId: string) => {
    const checkout = await startCheckout(orderId);
    if (checkout === "failed") return { error: { message: "No se pudo iniciar el pago. Inténtalo de nuevo." } };
    if (checkout === "paid") await fetchOrders();
    return { error: null };
  }, [fetchOrders]);

  /** Cancela el pedido (solo el propietario); si ya estaba pagado, el servidor encola el reembolso. */
  const cancelOrder = useCallback(async (orderId: string) => {
    const { data, error } = await supabase.rpc("request_order_cancellation", { p_order_id: orderId });
    if (error) return { error: { message: orderErrorMessage(error.message) } };
    const decision = String(data);
    const refusal = cancelRefusalMessage(decision);
    if (refusal) return { error: { message: refusal } };
    await fetchOrders();
    return { error: null, result: decision };
  }, [fetchOrders]);

  /** Abre la factura con una URL firmada de corta duración. */
  const openInvoice = useCallback(async (order: Order): Promise<{ error: { message: string } | null }> => {
    if (!order.invoice_path) return { error: null };
    const popup = window.open("", "_blank");
    if (popup) popup.opener = null;
    const { data, error } = await supabase.storage
      .from("invoices")
      .createSignedUrl(order.invoice_path, INVOICE_URL_TTL_SECONDS);
    if (error || !data) {
      popup?.close();
      console.error("No se pudo firmar la factura:", error);
      return { error: { message: "No se pudo abrir la factura. Inténtalo de nuevo." } };
    }
    if (popup) {
      popup.location.replace(data.signedUrl);
    } else {
      window.open(data.signedUrl, "_blank", "noopener,noreferrer");
    }
    return { error: null };
  }, []);

  return { orders, steps, loading, fetchOrders, createOrder, retryProcessOrder, payOrder, cancelOrder, openInvoice };
}
