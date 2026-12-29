import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AGENT_LIMITS, formatEurFromMinor } from "@nexus/domain";
import { getSupabase } from "../lib/supabase";
import { shipmentLabel } from "../lib/shipmentStatus";
import { useOperatorSession, type SignInOutcome } from "./useOperatorSession";

/** Fila de list_pending_approvals: sin datos de la persona, solo el pedido y el importe. */
interface PendingApproval {
  proposal_id: string;
  order_ref: string;
  refund_minor: number;
  order_status: string;
  shipment_status: string | null;
  awaiting_since: string;
}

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

function isAuthzError(error: { code?: string; status?: number } | null | undefined, httpStatus?: number): boolean {
  if (httpStatus === 401 || httpStatus === 403) return true;
  if (!error) return false;
  return (
    error.code === "42501" ||
    error.code === "PGRST301" ||
    error.code === "PGRST303" ||
    error.status === 401 ||
    error.status === 403
  );
}

function SignInForm({ onSignIn }: { onSignIn: (email: string, password: string) => Promise<SignInOutcome> }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    let outcome: SignInOutcome;
    try {
      outcome = await onSignIn(email.trim(), password);
    } catch {
      outcome = "network-error";
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
    if (outcome === "invalid-credentials") setError("Correo o contraseña incorrectos.");
    else if (outcome === "network-error") setError("No se pudo conectar para iniciar sesión. Inténtalo de nuevo.");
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
      <button type="submit" className="btn-primary btn-start" disabled={busy} aria-busy={busy}>
        {busy ? "Entrando…" : "Entrar"}
      </button>
    </form>
  );
}

function PendingList({ onSessionInvalid }: { onSessionInvalid: () => Promise<void> }) {
  const [rows, setRows] = useState<PendingApproval[]>([]);
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [busyAction, setBusyAction] = useState<{ id: string; action: "approve" | "reject" } | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const approveBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const restoreApproveIdRef = useRef<string | null>(null);
  const focusNoticeRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (confirmId) {
      confirmBtnRef.current?.focus();
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
          restoreApproveIdRef.current = confirmId;
          setConfirmId(null);
        }
      };
      document.addEventListener("keydown", onKeyDown);
      return () => document.removeEventListener("keydown", onKeyDown);
    }
    if (restoreApproveIdRef.current) {
      const targetId = restoreApproveIdRef.current;
      restoreApproveIdRef.current = null;
      approveBtnRefs.current.get(targetId)?.focus();
    }
    return undefined;
  }, [confirmId]);

  useEffect(() => {
    if (focusNoticeRef.current && notice) {
      focusNoticeRef.current = false;
      noticeRef.current?.focus();
    }
  }, [notice, rows]);

  const apply = useCallback((data: unknown, failed: boolean) => {
    setLoading(false);
    if (failed) {
      setError("No se pudo cargar la cola. Inténtalo de nuevo.");
      return;
    }
    setError(null);
    setRows((data ?? []) as PendingApproval[]);
  }, []);

  const load = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    const seq = ++requestSeqRef.current;
    setReloading(true);
    setNotice(null);
    setConfirmId(null);
    try {
      const { data, error: rpcError, status } = await getSupabase().rpc("list_pending_approvals");
      if (!mountedRef.current || seq !== requestSeqRef.current) return;
      if (isAuthzError(rpcError, status)) {
        await onSessionInvalid();
        return;
      }
      apply(data, rpcError !== null);
    } catch {
      if (mountedRef.current && seq === requestSeqRef.current) apply(null, true);
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setReloading(false);
    }
  };

  useEffect(() => {
    let alive = true;
    const seq = ++requestSeqRef.current;
    void Promise.resolve(getSupabase().rpc("list_pending_approvals"))
      .then(({ data, error: rpcError, status }) => {
        if (!alive || !mountedRef.current || seq !== requestSeqRef.current) return;
        if (isAuthzError(rpcError, status)) {
          void onSessionInvalid();
          return;
        }
        apply(data, rpcError !== null);
      })
      .catch(() => {
        if (alive && mountedRef.current && seq === requestSeqRef.current) apply(null, true);
      });
    return () => {
      alive = false;
    };
  }, [apply, onSessionInvalid]);

  const decide = async (row: PendingApproval, approve: boolean) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    requestSeqRef.current += 1;
    setBusyAction({ id: row.proposal_id, action: approve ? "approve" : "reject" });
    setConfirmId(null);
    setError(null);
    try {
      const { data, error: rpcError, status } = await getSupabase().rpc("decide_agent_approval", {
        p_proposal_id: row.proposal_id,
        p_approve: approve,
      });
      if (!mountedRef.current) return;
      if (data === "forbidden" || isAuthzError(rpcError, status)) {
        await onSessionInvalid();
        return;
      }
      if (rpcError) {
        setError("No se pudo guardar la decisión. Inténtalo de nuevo.");
        return;
      }
      requestSeqRef.current += 1;
      focusNoticeRef.current = true;
      setRows((current) => current.filter((r) => r.proposal_id !== row.proposal_id));
      setNotice(decisionMessage(row.order_ref, String(data)));
    } catch {
      if (mountedRef.current) setError("No se pudo guardar la decisión. Inténtalo de nuevo.");
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setBusyAction(null);
    }
  };

  const isBusy = busyAction !== null;
  const countText = loading
    ? "Cargando…"
    : error && rows.length === 0
      ? "Sin datos cargados."
      : rows.length === 0
        ? "No hay reembolsos esperando."
        : `${rows.length} esperando decisión`;

  return (
    <>
      <div className="approvals__bar">
        <p className="approvals__count">{countText}</p>
        <button
          type="button"
          className="btn-secondary"
          disabled={reloading || isBusy}
          aria-busy={reloading}
          onClick={() => void load()}
        >
          {reloading ? "Recargando…" : "Recargar"}
        </button>
      </div>
      <p ref={noticeRef} tabIndex={-1} role="status" className="approvals__notice">{notice}</p>
      {error && <p role="alert" className="approvals__error">{error}</p>}
      {rows.length > 0 && (
        <table className="approvals__table">
          <caption className="visually-hidden">Reembolsos del asistente que esperan a un operador</caption>
          <thead>
            <tr>
              <th scope="col">Pedido</th>
              <th scope="col">Reembolso</th>
              <th scope="col">Estado del pedido</th>
              <th scope="col">Envío</th>
              <th scope="col">Espera desde</th>
              <th scope="col"><span className="visually-hidden">Decisión</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isRowApproving = busyAction?.id === row.proposal_id && busyAction.action === "approve";
              const isRowRejecting = busyAction?.id === row.proposal_id && busyAction.action === "reject";
              const isConfirming = confirmId === row.proposal_id;
              const formattedAmount = formatEurFromMinor(row.refund_minor);
              const shipmentText = row.shipment_status ? shipmentLabel(row.shipment_status) : "Sin envío";

              return (
                <tr key={row.proposal_id}>
                  <th scope="row" className="approvals__ref">{row.order_ref}</th>
                  <td className="approvals__amount" data-label="Reembolso">{formattedAmount}</td>
                  <td data-label="Estado del pedido">{ORDER_STATUS[row.order_status] ?? row.order_status}</td>
                  <td data-label="Envío">{shipmentText}</td>
                  <td data-label="Espera desde">{formatSince(row.awaiting_since)}</td>
                  <td className="approvals__actions">
                    {isConfirming ? (
                      <div className="approvals__confirm" role="group" aria-label={`Confirmar reembolso del pedido ${row.order_ref}`}>
                        <span className="approvals__confirm-text">¿Aprobar {formattedAmount}?</span>
                        <div className="approvals__buttons">
                          <button
                            ref={confirmBtnRef}
                            type="button"
                            className="btn-primary btn-start"
                            disabled={isBusy || reloading}
                            aria-busy={isRowApproving}
                            aria-label={`Confirmar aprobación del reembolso del pedido ${row.order_ref}`}
                            onClick={() => void decide(row, true)}
                          >
                            Confirmar aprobación
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={isBusy || reloading}
                            onClick={() => {
                              restoreApproveIdRef.current = row.proposal_id;
                              setConfirmId(null);
                            }}
                          >
                            Cancelar
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="approvals__buttons">
                        <button
                          ref={(el) => {
                            if (el) approveBtnRefs.current.set(row.proposal_id, el);
                            else approveBtnRefs.current.delete(row.proposal_id);
                          }}
                          type="button"
                          className="btn-primary btn-start"
                          disabled={isBusy || reloading}
                          aria-busy={isRowApproving}
                          aria-label={`Aprobar el reembolso del pedido ${row.order_ref}`}
                          onClick={() => setConfirmId(row.proposal_id)}
                        >
                          {isRowApproving ? "Procesando…" : "Aprobar"}
                        </button>
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={isBusy || reloading}
                          aria-busy={isRowRejecting}
                          aria-label={`Rechazar el reembolso del pedido ${row.order_ref}`}
                          onClick={() => void decide(row, false)}
                        >
                          {isRowRejecting ? "Procesando…" : "Rechazar"}
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}

/** /aprobaciones: el operador aprueba o rechaza los reembolsos grandes del asistente (ADR 0016). */
export function Approvals() {
  const { session, signIn, signOut, revalidate } = useOperatorSession();
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    document.title = "Aprobaciones | Nexus Flota";
  }, []);

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOut();
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <main className="approvals">
      <header className="approvals__head">
        <h1 className="approvals__title">Aprobaciones</h1>
        <div className="approvals__head-actions">
          <a className="approvals__back" href="/">Panel de flota</a>
          {(session.state === "operator" || session.state === "not-operator" || session.state === "error") && (
            <button
              type="button"
              className="btn-secondary"
              disabled={signingOut}
              aria-busy={signingOut}
              onClick={() => void handleSignOut()}
            >
              {signingOut ? "Cerrando sesión…" : "Cerrar sesión"}
            </button>
          )}
        </div>
      </header>
      <p className="approvals__lead">Reembolsos de más de {APPROVAL_THRESHOLD_EUROS} € que el asistente propuso y la persona confirmó.</p>
      {session.state === "loading" && <p className="approvals__count">Cargando…</p>}
      {session.state === "signed-out" && <SignInForm onSignIn={signIn} />}
      {session.state === "not-operator" && <p role="alert" className="approvals__error">Esta cuenta no es de operador.</p>}
      {session.state === "error" && (
        <div className="approvals__session-error" role="alert">
          <p className="approvals__error">No se pudo verificar tu sesión de operador.</p>
          <button type="button" className="btn-secondary" onClick={() => void revalidate()}>
            Reintentar
          </button>
        </div>
      )}
      {session.state === "operator" && <PendingList onSessionInvalid={revalidate} />}
    </main>
  );
}
