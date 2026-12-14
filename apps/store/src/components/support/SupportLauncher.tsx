import { forwardRef } from "react";
import { AssistantAvatar } from "./AssistantAvatar";

interface SupportLauncherProps {
  isOpen: boolean;
  onToggle: () => void;
  /** id del panel que abre y cierra. */
  controls: string;
}

/** Botón redondo fijo abajo a la derecha que abre y cierra el chat del asistente. */
export const SupportLauncher = forwardRef<HTMLButtonElement, SupportLauncherProps>(function SupportLauncher(
  { isOpen, onToggle, controls },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      className={`support-launcher ${isOpen ? "support-launcher--open" : ""}`}
      aria-label={isOpen ? "Cerrar el asistente" : "Abrir el asistente"}
      aria-expanded={isOpen}
      aria-controls={controls}
      onClick={onToggle}
    >
      {isOpen ? (
        <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path d="M6 6l12 12M18 6 6 18" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" />
        </svg>
      ) : (
        <AssistantAvatar size={40} />
      )}
    </button>
  );
});
