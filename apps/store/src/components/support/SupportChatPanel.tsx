import { useEffect, useRef, useState, type FormEvent } from "react";
import { AGENT_LIMITS } from "@nexus/domain";
import { useEscapeToClose } from "../../hooks/useDrawer";
import type { ProposalCard, SupportChat } from "../../hooks/useSupportChat";
import { Button } from "../ui/Button";
import { AssistantAvatar } from "./AssistantAvatar";
import { TurnstileWidget, type TurnstileHandle } from "./TurnstileWidget";

interface SupportChatPanelProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  chat: SupportChat;
}

const euros = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
const hour = new Intl.DateTimeFormat("es-ES", { hour: "2-digit", minute: "2-digit" });

function Proposal({ proposal, onConfirm, onReject }: {
  proposal: ProposalCard;
  onConfirm: (id: string) => unknown;
  onReject: (id: string) => unknown;
}) {
  const title = `Cancelar el pedido ${proposal.orderRef}`;
  const working = proposal.state === "working";
  return (
    <div className="support-proposal" role="group" aria-label={title}>
      <p className="support-proposal__title">{title}</p>
      <p className="support-proposal__detail">
        {proposal.refundMinor > 0
          ? `Se te devolverán ${euros.format(proposal.refundMinor / 100)} a la tarjeta del pago.`
          : "No hay nada que devolver: el pedido no está pagado."}
      </p>
      {proposal.state === "open" || working ? (
        <div className="support-proposal__actions">
          <Button size="sm" disabled={working} onClick={() => onConfirm(proposal.id)}>Confirmar cancelación</Button>
          <Button size="sm" variant="ghost" disabled={working} onClick={() => onReject(proposal.id)}>No, gracias</Button>
        </div>
      ) : (
        <p className={`support-proposal__note support-proposal__note--${proposal.state}`}>{proposal.note}</p>
      )}
    </div>
  );
}

/** Ventana de chat flotante y no modal: la tienda sigue usable mientras está abierta. */
export function SupportChatPanel({ id, isOpen, onClose, chat }: SupportChatPanelProps) {
  const [draft, setDraft] = useState("");
  const [showChats, setShowChats] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const turnstile = useRef<TurnstileHandle>(null);
  useEscapeToClose(isOpen, onClose);
  useEffect(() => {
    if (isOpen) input.current?.focus();
  }, [isOpen]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim() || chat.pending || verifying) return;
    const text = draft;
    setDraft("");
    let token: string | undefined;
    if (chat.needsCaptcha) {
      setVerifying(true);
      try {
        token = (await turnstile.current?.getToken()) ?? undefined;
      } finally {
        setVerifying(false);
      }
    }
    void chat.send(text, token);
  };

  const pick = (id: string) => {
    chat.selectChat(id);
    setShowChats(false);
    input.current?.focus();
  };

  return (
    <dialog id={id} open={isOpen} className="support-panel" aria-label="Asistente">
        <div className="support-panel__header">
          <AssistantAvatar size={36} />
          <div className="support-panel__titles">
            <h2 className="support-panel__title">Asistente Nexus</h2>
            <p className="support-panel__subtitle">Responde una IA</p>
          </div>
          <button type="button" className="drawer__close" onClick={onClose} aria-label="Cerrar">×</button>
        </div>
        <div className="support-panel__toolbar">
          <Button size="sm" variant="ghost" aria-pressed={showChats} onClick={() => setShowChats((v) => !v)}>Tus chats</Button>
          <Button size="sm" variant="ghost" onClick={() => { chat.newChat(); setShowChats(false); input.current?.focus(); }}>Nuevo chat</Button>
        </div>

        {showChats && (
          <div className="support-panel__body">
            {chat.chats.length === 0 ? (
              <p className="support__intro">Aún no has empezado ningún chat.</p>
            ) : (
              <ul className="support-chats" aria-label="Tus chats">
                {chat.chats.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      className="support-chats__item"
                      aria-current={c.id === chat.activeChatId ? "true" : undefined}
                      onClick={() => pick(c.id)}
                    >
                      <span className="support-chats__title">{c.title}</span>
                      <span className="support-chats__time">{hour.format(new Date(c.createdAt))}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="support-panel__body support" hidden={showChats}>
          <p className="support__intro">
            Pregunta por tus pedidos o pide cancelar uno. El asistente es una IA: puede proponerte cancelar,
            pero no cancela nada sin que lo confirmes.
          </p>
          <div className="support__log" role="log" aria-live="polite">
            {chat.messages.map((message, i) => (
              <div key={i} className={`support__msg support__msg--${message.role}`}>
                <p>{message.content}</p>
                {message.proposals?.map((p) => (
                  <Proposal key={p.id} proposal={p} onConfirm={chat.confirm} onReject={chat.reject} />
                ))}
              </div>
            ))}
            {chat.pending && <p className="support__msg support__msg--assistant support__pending">Pensando…</p>}
          </div>
          {verifying && <p className="support__verifying" role="status">Comprobando que no eres un bot…</p>}
          {chat.error && <p className="form-error form-error--global" role="alert">{chat.error}</p>}
        </div>

        <TurnstileWidget ref={turnstile} siteKey={import.meta.env.VITE_TURNSTILE_SITE_KEY ?? ""} />
        <form className="support-panel__footer support__form" onSubmit={(e) => void submit(e)} hidden={showChats}>
          <label htmlFor="support-input" className="visually-hidden">Tu mensaje</label>
          <input
            id="support-input"
            ref={input}
            className="form-input"
            value={draft}
            maxLength={AGENT_LIMITS.maxChars}
            placeholder="¿Dónde está mi pedido?"
            autoComplete="off"
            onChange={(e) => setDraft(e.target.value)}
          />
          <Button type="submit" disabled={chat.pending || verifying || !draft.trim()}>Enviar</Button>
        </form>
    </dialog>
  );
}
