import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import { z } from "zod";
import { emailProvider } from "../../../packages/domain/src/events.ts";
import { toPrintable, wrapText } from "../../../packages/domain/src/invoiceText.ts";
import { orderRef } from "../../../packages/domain/src/orderRef.ts";
import { errorFromStatus, StepError } from "./errors.ts";

export { errorFromStatus, StepError } from "./errors.ts";
export { orderRef as shortRef } from "../../../packages/domain/src/orderRef.ts";
export { refundWithStripe, stripeError, type RefundToExecute, type StripeRefundClient } from "./stripeRefund.ts";

export interface OrderItem {
  name: string;
  price: number;
  quantity: number;
}

export interface OrderRecord {
  id: string;
  user_id: string;
  status: string;
  total: number;
  items: OrderItem[];
  customer_name: string | null;
  customer_email: string;
  shipping_address: string | null;
  created_at?: string | null | undefined;
}

export const orderRecordSchema = z.object({
  id: z.uuid(),
  user_id: z.uuid(),
  status: z.string().min(1),
  total: z.coerce.number().finite().nonnegative(),
  items: z.array(z.object({
    name: z.string(),
    price: z.coerce.number().finite().nonnegative(),
    quantity: z.coerce.number().int().positive(),
  })),
  customer_name: z.string().nullable(),
  customer_email: z.string(),
  shipping_address: z.string().nullable(),
  created_at: z.string().nullable().optional(),
});

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ---------- PDF ----------
const PAGE_SIZE: [number, number] = [595.28, 841.89];
const BILLING_X = 300;
const BILLING_WIDTH = 245;
const BOTTOM_MARGIN = 50;

export async function renderInvoicePdf(order: OrderRecord): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  // Helvetica solo codifica WinAnsi: todo texto que venga de fuera pasa por aquí.
  const supported = new Set(font.getCharacterSet());
  const printable = (value: unknown) => toPrintable(String(value), supported);

  let page = pdfDoc.addPage(PAGE_SIZE);
  const { height } = page.getSize();

  page.drawText("NEXUS COMMERCE", { x: 50, y: height - 60, size: 24, font: bold, color: rgb(0.1, 0.1, 0.1) });
  page.drawText("FACTURA OFICIAL", { x: 50, y: height - 85, size: 12, font, color: rgb(0.4, 0.4, 0.4) });

  const parsedDate = order.created_at ? new Date(order.created_at) : new Date();
  const invoiceDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  page.drawText(`Ref Pedido: ${orderRef(order.id)}`, { x: 50, y: height - 130, size: 10, font: bold });
  page.drawText(`Fecha: ${invoiceDate.toLocaleDateString("es-ES")}`, { x: 50, y: height - 145, size: 10, font });

  page.drawText("FACTURAR A:", { x: BILLING_X, y: height - 130, size: 10, font: bold });
  let billingY = height - 145;
  for (const value of [order.customer_name || "Cliente Contado", order.customer_email || "N/A", order.shipping_address || "N/A"]) {
    for (const line of wrapText(printable(value), BILLING_WIDTH, (text) => font.widthOfTextAtSize(text, 10))) {
      page.drawText(line, { x: BILLING_X, y: billingY, size: 10, font });
      billingY -= 13;
    }
    billingY -= 2;
  }

  // La tabla baja lo que ocupe el bloque de facturación.
  let y = Math.min(height - 230, billingY - 30);
  /** Página nueva si lo que viene, de alto `needed`, no cabe. */
  const ensureRoom = (needed: number) => {
    if (y - needed >= BOTTOM_MARGIN) return;
    page = pdfDoc.addPage(PAGE_SIZE);
    y = height - 60;
  };
  ensureRoom(25);
  page.drawRectangle({ x: 50, y: y - 5, width: 495, height: 20, color: rgb(0.95, 0.95, 0.95) });
  page.drawText("CANT.", { x: 60, y, size: 9, font: bold });
  page.drawText("CONCEPTO", { x: 120, y, size: 9, font: bold });
  page.drawText("PRECIO", { x: 420, y, size: 9, font: bold });
  page.drawText("TOTAL", { x: 490, y, size: 9, font: bold });
  y -= 30;

  for (const item of order.items) {
    const lineTotal = (item.quantity * item.price).toFixed(2);
    ensureRoom(25);
    page.drawText(`${item.quantity}`, { x: 65, y, size: 10, font });
    page.drawText(printable(item.name).substring(0, 40), { x: 120, y, size: 10, font });
    page.drawText(`${item.price} €`, { x: 420, y, size: 10, font });
    page.drawText(`${lineTotal} €`, { x: 490, y, size: 10, font });
    y -= 25;
  }

  ensureRoom(45); // la línea y el total van juntos
  y -= 20;
  page.drawLine({ start: { x: 350, y }, end: { x: 545, y }, thickness: 1, color: rgb(0.8, 0.8, 0.8) });
  y -= 25;
  page.drawText("TOTAL A PAGAR:", { x: 350, y, size: 12, font: bold });
  page.drawText(`${Number(order.total).toFixed(2)} €`, {
    x: 480, y, size: 14, font: bold, color: rgb(0.1, 0.5, 0.9),
  });

  return await pdfDoc.save();
}

// ---------- Email ----------
export interface Mailer {
  send(to: string, subject: string, html: string): Promise<void>;
}

export function createMailer(env: (key: string) => string | undefined): Mailer {
  if (emailProvider(env("EMAIL_PROVIDER")) === "log") {
    // Por defecto no envía nada, solo deja constancia (sin el destinatario).
    return { send: (_to, subject) => { console.log(JSON.stringify({ level: "info", msg: "email.log", subject })); return Promise.resolve(); } };
  }

  const apiKey = (env("BREVO_API_KEY") ?? "").trim();
  const senderEmail = (env("SENDER_EMAIL") ?? "").trim();

  return {
    async send(to, subject, html) {
      if (!apiKey || !senderEmail) {
        throw new StepError("Brevo sin configurar (BREVO_API_KEY/SENDER_EMAIL)", "permanent");
      }

      let res: Response;
      try {
        res = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { accept: "application/json", "api-key": apiKey, "content-type": "application/json" },
          body: JSON.stringify({
            sender: { name: "Nexus Commerce", email: senderEmail },
            to: [{ email: to }],
            subject,
            htmlContent: html,
          }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (error) {
        throw new StepError(`Brevo inalcanzable: ${error instanceof Error ? error.message : String(error)}`, "transient");
      }

      if (!res.ok) {
        let code: string | undefined;
        try {
          const body = (await res.json()) as { code?: unknown };
          if (typeof body.code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(body.code)) {
            code = `code=${body.code}`;
          }
        } catch {
          // Cuerpo no JSON o ilegible: solo propagamos el estado HTTP sin volcar PII.
        }
        throw errorFromStatus("Brevo", res.status, code);
      }
    },
  };
}

export function buildOrderEmail(order: OrderRecord, invoiceUrl: string, trackingLink: string): string {
  const itemsHtml = order.items
    .map((i) => `<li>${escapeHtml(i.quantity)}x ${escapeHtml(i.name)} - ${escapeHtml(i.price)}€</li>`)
    .join("");

  return `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; color: #333;">
      <h2 style="color: #1A1A1A;">¡Gracias por tu pedido, ${escapeHtml(order.customer_name || "cliente")}!</h2>
      <p>Tu pedido ha sido procesado correctamente y hemos generado tu factura oficial.</p>
      <div style="background-color: #f9f9f9; padding: 20px; border-radius: 8px; margin: 20px 0;">
        <h3 style="margin-top: 0;">Resumen:</h3>
        <ul style="padding-left: 20px;">${itemsHtml}</ul>
        <h3 style="border-top: 1px solid #ddd; padding-top: 15px;">Total: ${Number(order.total).toFixed(2)}€</h3>
      </div>
      <a href="${escapeHtml(invoiceUrl)}" style="background-color: #1A1A1A; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; display: inline-block; font-weight: bold; margin-bottom: 15px;">Descargar Factura PDF</a>
      <br />
      <a href="${escapeHtml(trackingLink)}" style="background-color: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; display: inline-block; font-weight: bold;">Rastrear tu envío en tiempo real</a>
    </div>
  `;
}
