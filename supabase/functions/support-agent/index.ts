// Agente de postventa (ADR 0013). Lee y propone con el JWT de la persona; nunca ejecuta acciones.
// Modelo: Gemini con GOOGLE_GENERATIVE_AI_API_KEY, o el modelo fake con AGENT_FAKE=true (solo local y CI).
// Sin ninguno de los dos responde 503.

import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createClient } from "npm:@supabase/supabase-js@2";
import { orderRef } from "../../../packages/domain/src/orderRef.ts";
import { corsHeaders, json, log } from "../_shared/http.ts";
import { type AgentData, type OrderSummary, type ProposalResult, runAgentTurn } from "./agent.ts";
import { fakeAgentModel } from "./fakeModel.ts";
import { handleAgentRequest } from "./handler.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const apiKey = Deno.env.get("GOOGLE_GENERATIVE_AI_API_KEY");
const fake = Deno.env.get("AGENT_FAKE") === "true";
const modelId = Deno.env.get("AGENT_MODEL") ?? "gemini-3.5-flash-lite";

const admin = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");
const google = apiKey ? createGoogleGenerativeAI({ apiKey }) : null;

// deno-lint-ignore no-explicit-any
function dataFor(asUser: any): AgentData {
  return {
    async listOrders() {
      const { data, error } = await asUser
        .from("orders")
        .select("id, status, total, created_at, shipments(status)")
        .order("created_at", { ascending: false })
        .limit(10);
      if (error) throw new Error(`orders: ${error.message}`);
      return (data ?? []).map((o: {
        id: string;
        status: string;
        total: number;
        created_at: string;
        shipments: { status: string }[] | { status: string } | null;
      }): OrderSummary => ({
        ref: orderRef(o.id),
        status: o.status,
        total: Number(o.total),
        createdAt: o.created_at,
        shipmentStatus: (Array.isArray(o.shipments) ? o.shipments[0]?.status : o.shipments?.status) ?? null,
      }));
    },
    async shipmentStatus(ref) {
      const orders = await this.listOrders();
      const order = orders.find((o) => o.ref === ref);
      return order ? { found: true, orderStatus: order.status, shipmentStatus: order.shipmentStatus } : { found: false };
    },
    async proposeCancellation(ref) {
      const { data, error } = await asUser.rpc("propose_order_cancellation", { p_order_ref: ref });
      if (error) throw new Error(`propose: ${error.message}`);
      return data as ProposalResult;
    },
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405);

  const authorization = req.headers.get("Authorization");
  if (!authorization) return json({ error: "AUTH_REQUIRED" }, 401);

  // Cliente con el JWT de la persona: la RLS y auth.uid() deciden qué pedidos ve y puede proponer.
  const asUser = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: authorization } } });
  const model = fake ? fakeAgentModel() : google ? google(modelId) : null;

  const result = await handleAgentRequest(await req.json().catch(() => null), {
    enabled: model !== null,
    model: fake ? "fake-agent" : modelId,
    now: () => Date.now(),
    log,
    async startTurn() {
      const { data, error } = await asUser.rpc("start_agent_turn");
      if (error) throw new Error(`start_agent_turn: ${error.message}`);
      return { decision: data.decision, turnId: data.turn_id };
    },
    runTurn: (messages) => runAgentTurn({ model: model!, data: dataFor(asUser), messages }),
    async audit(row) {
      const { error } = await admin.from("agent_turns").update({
        outcome: row.outcome,
        user_message: row.userMessage,
        reply: row.reply,
        tool_calls: row.toolCalls,
        model: row.model,
        input_tokens: row.inputTokens,
        output_tokens: row.outputTokens,
        duration_ms: row.durationMs,
      }).eq("id", row.turnId);
      if (error) log("error", "agent.audit_failed", { turnId: row.turnId, error: error.message });
    },
  }).catch((error: unknown) => {
    log("error", "agent.unexpected", { error: error instanceof Error ? error.name : "unknown" });
    return { status: 502, body: { error: "AGENT_FAILED" } };
  });

  return json(result.body, result.status);
});
