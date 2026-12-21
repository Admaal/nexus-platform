import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AGENT_LIMITS } from "@nexus/domain";
import { getSupabase } from "../lib/supabase";
import { useOperatorSession } from "./useOperatorSession";

/** Fila de list_pending_approvals: sin datos de la persona, solo el pedido y el importe. */
interface PendingApproval {
  proposal_id: string;
  order_ref: string;
  refund_minor: number;
  order_status: string;
  shipment_status: string | null;
  awaiting_since: string;
}

const euros = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
const since = new Intl.DateTimeFormat("es-ES", { dateStyle: "short", timeStyle: "short" });
const APPROVAL_THRESHOLD_EUROS = AGENT_LIMITS.approvalThresholdMinor / 100;

function formatSince(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : since.format(date);
}

const ORDER_STATUS: Record<string, string> = {
  PENDING: "Pendiente",
  PROCESSING: "En preparación",
  COMPLETED: "Enviado",
  FAILED: "Con incidencia",
  CANCELLED: "Cancelado",
  REFUNDING: "Reembolsando",
  REFUNDED: "Reembolsado",
};

function decisionMessage(ref: string, result: string): string {
  if (result === "cancel-and-refund" || result === "cancel-unpaid") return `Pedido ${ref}: reembolso aprobado.`;
  if (result === "declined") return `Pedido ${ref}: reembolso rechazado.`;
  if (result === "too-late") return `Pedido ${ref}: ya se entregó, no se reembolsa.`;
  if (result === "already-cancelled") return `Pedido ${ref}: ya estaba cancelado.`;
  return `Pedido ${ref}: ya no estaba pendiente.`;
}

function SignInForm({ onSignIn }: { onSignIn: (email: string, password: string) => Promise<boolean> }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    let ok = false;
    try {
      ok = await onSignIn(email.trim(), password);
    } catch {
      // ok permanece en false; mostramos el mismo mensaje de error abajo.
    } finally {
      setBusy(false);
    }
    if (!ok) setError("Correo o contraseña incorrectos.");
  };

  return (
    <form className="approvals__signin" onSubmit={submit}>
      <label className="approvals__field">
        Correo
        <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label className="approvals__field">
        Contraseña
        <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
      {error && <p role="alert" className="approvals__error">{error}</p>}
      <button type="submit" className="btn-primary btn-start" disabled={busy}>Entrar</button>
    </form>
  );
}

function PendingList() {
  const [rows, setRows] = useState<PendingApproval[] | null>(null);
  const [reloading, setReloading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const apply = useCallback((data: unknown, failed: boolean) => {
    if (failed) {
      setError("No se pudo cargar la cola. Inténtalo de nuevo.");
      return;
    }
    setError(null);
    setRows((data ?? []) as PendingApproval[]);
  }, []);

  const load = async () => {
    if (reloading || busyId !== null) return;
    const seq = ++requestSeqRef.current;
    setReloading(true);
    try {
      const { data, error: rpcError } = await getSupabase().rpc("list_pending_approvals");
      if (seq === requestSeqRef.current) apply(data, rpcError !== null);
    } catch {
      if (seq === requestSeqRef.current) apply(null, true);
    } finally {
      setReloading(false);
    }
  };

  useEffect(() => {
    let alive = true;
    const seq = ++requestSeqRef.current;
    void Promise.resolve(getSupabase().rpc("list_pending_approvals"))
      .then(({ data, error: rpcError }) => {
        if (alive && seq === requestSeqRef.current) apply(data, rpcError !== null);
      })
      .catch(() => {
        if (alive && seq === requestSeqRef.current) apply(null, true);
      });
    return () => {
      alive = false;
    };
  }, [apply]);

  const decide = async (row: PendingApproval, approve: boolean) => {
    if (busyId !== null || reloading) return;
    requestSeqRef.current += 1;
    setBusyId(row.proposal_id);
    setError(null);
    try {
      const { data, error: rpcError } = await getSupabase().rpc("decide_agent_approval", {
        p_proposal_id: row.proposal_id,
        p_approve: approve,
      });
      if (rpcError || data === "forbidden") {
        setError("No se pudo guardar la decisión. Inténtalo de nuevo.");
        return;
      }
      requestSeqRef.current += 1;
      setRows((current) => current?.filter((r) => r.proposal_id !== row.proposal_id) ?? null);
      setNotice(decisionMessage(row.order_ref, String(data)));
    } catch {
      setError("No se pudo guardar la decisión. Inténtalo de nuevo.");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <div className="approvals__bar">
        <p className="approvals__count">
          {rows === null ? "Cargando…" : rows.length === 0 ? "No hay reembolsos esperando." : `${rows.length} esperando decisión`}
        </p>
        <button type="button" className="btn-secondary enabled" disabled={reloading || busyId !== null} onClick={() => void load()}>Recargar</button>
      </div>
      <p role="status" className="approvals__notice">{notice}</p>
      {error && <p role="alert" className="approvals__error">{error}</p>}
      {rows && rows.length > 0 && (
        <table className="approvals__table">
          <caption className="visually-hidden">Reembolsos del asistente que esperan a un operador</caption>
          <thead>
            <tr>
              <th scope="col">Pedido</th>
              <th scope="col">Reembolso</th>
              <th scope="col">Estado del pedido</th>
              <th scope="col">Espera desde</th>
              <th scope="col"><span className="visually-hidden">Decisión</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.proposal_id}>
                <th scope="row" className="approvals__ref">{row.order_ref}</th>
                <td className="approvals__amount">{euros.format(row.refund_minor / 100)}</td>
                <td>{ORDER_STATUS[row.order_status] ?? row.order_status}</td>
                <td>{formatSince(row.awaiting_since)}</td>
                <td className="approvals__actions">
                  <div className="approvals__buttons">
                    <button
                      type="button"
                      className="btn-primary btn-start"
                      disabled={busyId !== null || reloading}
                      aria-label={`Aprobar el reembolso del pedido ${row.order_ref}`}
                      onClick={() => void decide(row, true)}
                    >
                      Aprobar
                    </button>
                    <button
                      type="button"
                      className="btn-secondary enabled"
                      disabled={busyId !== null || reloading}
                      aria-label={`Rechazar el reembolso del pedido ${row.order_ref}`}
                      onClick={() => void decide(row, false)}
                    >
                      Rechazar
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** /aprobaciones: el operador aprueba o rechaza los reembolsos grandes del asistente (ADR 0016). */
export function Approvals() {
  const { session, signIn, signOut } = useOperatorSession();

  return (
    <main className="approvals">
      <header className="approvals__head">
        <h1 className="approvals__title">Aprobaciones</h1>
        {(session.state === "operator" || session.state === "not-operator") && (
          <button type="button" className="btn-secondary enabled" onClick={() => void signOut()}>Cerrar sesión</button>
        )}
      </header>
      <p className="approvals__lead">Reembolsos de más de {APPROVAL_THRESHOLD_EUROS} € que el asistente propuso y la persona confirmó.</p>
      {session.state === "loading" && <p className="approvals__count">Cargando…</p>}
      {session.state === "signed-out" && <SignInForm onSignIn={signIn} />}
      {session.state === "not-operator" && <p role="alert" className="approvals__error">Esta cuenta no es de operador.</p>}
      {session.state === "operator" && <PendingList />}
    </main>
  );
}
