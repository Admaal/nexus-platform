import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { AGENT_LIMITS, formatEurFromMinor } from "@nexus/domain";
import { useEscapeToClose } from "../../hooks/useDrawer";
import type { ProposalCard, SupportChat } from "../../hooks/useSupportChat";
import { agentErrorMessage } from "../../lib/orderErrors";
import { Button } from "../ui/Button";
import { AssistantAvatar } from "./AssistantAvatar";
import { GREETING } from "./GreetingBubble";
import { TurnstileWidget, type TurnstileHandle } from "./TurnstileWidget";

interface SupportChatPanelProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  chat: SupportChat;
}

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
          ? `Se te devolverán ${formatEurFromMinor(proposal.refundMinor)} a la tarjeta del pago.`
          : "No hay nada que devolver: el pedido no está pagado."}
      </p>
      {proposal.state === "open" || working ? (
        <>
          <div className="support-proposal__actions">
            <Button size="sm" disabled={working} onClick={() => onConfirm(proposal.id)}>Confirmar cancelación</Button>
            <Button size="sm" variant="ghost" disabled={working} onClick={() => onReject(proposal.id)}>No, gracias</Button>
          </div>
          {proposal.error && (
            <p className="support-proposal__note support-proposal__note--failed" role="alert">{proposal.error}</p>
          )}
        </>
      ) : (
        <p className={`support-proposal__note support-proposal__note--${proposal.state}`}>{proposal.note}</p>
      )}
    </div>
  );
}

/** Ventana de chat flotante y no modal: la tienda sigue usable mientras está abierta. */
export function SupportChatPanel({ id, isOpen, onClose, chat }: SupportChatPanelProps) {
  const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY ?? "";
  const [draft, setDraft] = useState("");
  const [showChats, setShowChats] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [captchaError, setCaptchaError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickyBottomRef = useRef(true);
  const turnstile = useRef<TurnstileHandle>(null);
  const generationRef = useRef(0);
  const activeChatIdRef = useRef(chat.activeChatId);
  const isOpenRef = useRef(isOpen);
  const [trackedOpen, setTrackedOpen] = useState(isOpen);
  const [trackedChatId, setTrackedChatId] = useState(chat.activeChatId);

  if (trackedOpen !== isOpen) {
    setTrackedOpen(isOpen);
    if (!isOpen) {
      setVerifying(false);
      setCaptchaError(null);
    }
  }
  if (trackedChatId !== chat.activeChatId) {
    setTrackedChatId(chat.activeChatId);
    setVerifying(false);
    setCaptchaError(null);
  }

  const cancelVerification = useCallback(() => {
    generationRef.current += 1;
    turnstile.current?.cancel();
    setVerifying(false);
    setCaptchaError(null);
  }, []);

  const handleEscape = useCallback(() => {
    if (document.querySelector('[aria-modal="true"]:not([inert])')) return;
    onClose();
  }, [onClose]);
  useEscapeToClose(isOpen, handleEscape);
  useEffect(() => {
    isOpenRef.current = isOpen;
    if (!isOpen) {
      generationRef.current += 1;
      turnstile.current?.cancel();
    }
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && !showChats) {
      input.current?.focus();
    }
  }, [isOpen, showChats]);

  useEffect(() => {
    activeChatIdRef.current = chat.activeChatId;
    generationRef.current += 1;
    turnstile.current?.cancel();
    stickyBottomRef.current = true;
  }, [chat.activeChatId]);

  useEffect(() => {
    if (!isOpen || showChats || !stickyBottomRef.current) return;
    const el = bodyRef.current;
    if (!el || typeof el.scrollTo !== "function") return;
    const reduce = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ top: el.scrollHeight, behavior: reduce ? "auto" : "smooth" });
  }, [isOpen, showChats, chat.messages, chat.pending]);

  const handleBodyScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    stickyBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim() || chat.pending || verifying) return;
    const text = draft;
    const startedGen = generationRef.current;
    const startedChatId = chat.activeChatId;
    setCaptchaError(null);
    let token: string | undefined;
    if (chat.needsCaptcha) {
      setVerifying(true);
      try {
        token = (await turnstile.current?.getToken()) ?? undefined;
      } finally {
        if (generationRef.current === startedGen) setVerifying(false);
      }
      if (generationRef.current !== startedGen || activeChatIdRef.current !== startedChatId || !isOpenRef.current) {
        return;
      }
      if (siteKey && !token) {
        setCaptchaError(agentErrorMessage("CAPTCHA_FAILED"));
        return;
      }
    }
    setDraft("");
    void chat.send(text, token);
  };

  const pick = (id: string) => {
    cancelVerification();
    chat.selectChat(id);
    setShowChats(false);
  };

  return (
    <dialog id={id} open={isOpen} className="support-panel" aria-label="Asistente">
        <div className="support-panel__header">
          <AssistantAvatar size={36} />
          <div className="support-panel__titles">
            <h2 className="support-panel__title">Asistente Nexus</h2>
            <p className="support-panel__subtitle">Responde una IA</p>
          </div>
          <div className="support-panel__actions">
            <button
              type="button"
              className="support-icon-btn"
              aria-label="Nuevo chat"
              title="Nuevo chat"
              onClick={() => { cancelVerification(); chat.newChat(); setShowChats(false); }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              type="button"
              className="support-icon-btn"
              aria-label="Tus chats"
              title="Tus chats"
              aria-pressed={showChats}
              onClick={() => setShowChats((v) => !v)}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
              {chat.chats.length > 1 && <span className="support-icon-btn__count" aria-hidden="true">{chat.chats.length}</span>}
            </button>
            <button type="button" className="support-icon-btn" onClick={onClose} aria-label="Cerrar" title="Cerrar">
              <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>

        {showChats && (
          <div className="support-panel__body support-panel__body--list">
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

        <div ref={bodyRef} className="support-panel__body support" hidden={showChats} onScroll={handleBodyScroll}>
          <div className="support__log" role="log" aria-live="polite" aria-busy={chat.pending}>
            <div className="support__msg support__msg--assistant support__msg--greeting">
              <p>{GREETING}</p>
            </div>
            <p className="support__intro">
              El asistente es una IA: puede proponerte cancelar, pero no cancela nada sin que lo confirmes.
            </p>
            {chat.messages.map((message, i) => (
              <div key={i} className={`support__msg support__msg--${message.role}`}>
                <p>{message.content}</p>
                {message.proposals?.map((p) => (
                  <Proposal key={p.id} proposal={p} onConfirm={chat.confirm} onReject={chat.reject} />
                ))}
              </div>
            ))}
            {chat.pending && chat.messages.at(-1)?.role !== "assistant" && (
              <p className="support__msg support__msg--assistant support__pending">
                <span className="support__dots" aria-hidden="true"><span /><span /><span /></span>Pensando…
              </p>
            )}
          </div>
          {verifying && (
            <p className="support__verifying" role="status">
              <span className="support__dots" aria-hidden="true"><span /><span /><span /></span>Comprobando que no eres un bot…
            </p>
          )}
          {(chat.error ?? captchaError) && <p className="form-error form-error--global" role="alert">{chat.error ?? captchaError}</p>}
        </div>

        {isOpen && chat.needsCaptcha && <TurnstileWidget ref={turnstile} siteKey={siteKey} />}
        <form className="support-panel__footer support__form" onSubmit={(e) => void submit(e)} hidden={showChats}>
          <label htmlFor="support-input" className="visually-hidden">Tu mensaje</label>
          <input
            id="support-input"
            ref={input}
            className="support__input"
            value={draft}
            maxLength={AGENT_LIMITS.maxChars}
            placeholder="¿Dónde está mi pedido?"
            autoComplete="off"
            onChange={(e) => setDraft(e.target.value)}
          />
          <button
            type="submit"
            className="support__send"
            aria-label="Enviar"
            title="Enviar"
            disabled={chat.pending || verifying || !draft.trim()}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </form>
    </dialog>
  );
}
