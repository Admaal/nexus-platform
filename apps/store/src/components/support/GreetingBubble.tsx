import { AssistantAvatar } from "./AssistantAvatar";

/** Saludo de la primera visita. Solo se muestra: nunca se envía al modelo. */
export const GREETING = "¡Hola! Soy el asistente de Nexus. Puedo decirte dónde está tu pedido o ayudarte a cancelarlo.";

/** Bocadillo junto al botón flotante la primera vez: pulsarlo abre el chat; la × lo descarta. */
export function GreetingBubble({ onOpen, onDismiss }: { onOpen: () => void; onDismiss: () => void }) {
  return (
    <div className="support-greeting">
      <button type="button" className="support-greeting__open" onClick={onOpen}>
        <AssistantAvatar size={28} />
        <span className="support-greeting__text">{GREETING}</span>
      </button>
      <button type="button" className="support-icon-btn support-greeting__close" aria-label="Cerrar el saludo" title="Cerrar el saludo" onClick={onDismiss}>
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}
