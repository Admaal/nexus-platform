import { useState, type FormEvent } from "react";
import { AGENT_LIMITS } from "@nexus/domain";
import { useEscapeToClose } from "../../hooks/useDrawer";
import type { ProposalCard, SupportChat } from "../../hooks/useSupportChat";
import { Button } from "../ui/Button";

interface SupportDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  chat: SupportChat;
}

const euros = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });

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

export function SupportDrawer({ isOpen, onClose, chat }: SupportDrawerProps) {
  const [draft, setDraft] = useState("");
  useEscapeToClose(isOpen, onClose);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim() || chat.pending) return;
    const text = draft;
    setDraft("");
    void chat.send(text);
  };

  return (
    <>
      {isOpen && <div className="overlay" onClick={onClose} />}
      <aside
        className={`drawer drawer--right ${isOpen ? "drawer--open" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="Ayuda"
        inert={!isOpen}
      >
        <div className="drawer__header">
          <h2 className="drawer__title">Ayuda</h2>
          <button className="drawer__close" onClick={onClose} aria-label="Cerrar">×</button>
        </div>

        <div className="drawer__body support">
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
          {chat.error && <p className="form-error form-error--global" role="alert">{chat.error}</p>}
        </div>

        <form className="drawer__footer support__form" onSubmit={submit}>
          <label htmlFor="support-input" className="visually-hidden">Tu mensaje</label>
          <input
            id="support-input"
            className="form-input"
            value={draft}
            maxLength={AGENT_LIMITS.maxChars}
            placeholder="¿Dónde está mi pedido?"
            autoComplete="off"
            onChange={(e) => setDraft(e.target.value)}
          />
          <Button type="submit" disabled={chat.pending || !draft.trim()}>Enviar</Button>
        </form>
      </aside>
    </>
  );
}
