import { useCallback, useId, useRef, useState } from "react";
import type { SupportChat } from "../../hooks/useSupportChat";
import { GreetingBubble } from "./GreetingBubble";
import { SupportChatPanel } from "./SupportChatPanel";
import { SupportLauncher } from "./SupportLauncher";

/** Marca de que la persona ya vio el saludo: desde entonces no hay «1» ni bocadillo. */
export const GREETED_KEY = "nexus.assistant.greeted";

function wasGreeted(): boolean {
  try {
    return localStorage.getItem(GREETED_KEY) === "1";
  } catch {
    return false;
  }
}

/** Botón flotante, saludo de la primera visita y ventana de chat. Al cerrar, el foco vuelve al botón. */
export function SupportWidget({ chat }: { chat: SupportChat }) {
  const [open, setOpen] = useState(false);
  const [greeted, setGreeted] = useState(wasGreeted);
  const launcher = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  const markGreeted = useCallback(() => {
    setGreeted(true);
    try {
      localStorage.setItem(GREETED_KEY, "1");
    } catch {
      // Sin almacenamiento, el saludo vuelve en la próxima carga: no es grave.
    }
  }, []);

  const openChat = useCallback(() => {
    markGreeted();
    setOpen(true);
  }, [markGreeted]);

  const close = useCallback(() => {
    setOpen(false);
    launcher.current?.focus();
  }, []);

  const dismissGreeting = useCallback(() => {
    markGreeted();
    launcher.current?.focus();
  }, [markGreeted]);

  return (
    <>
      <SupportChatPanel id={panelId} isOpen={open} onClose={close} chat={chat} />
      {!greeted && !open && <GreetingBubble onOpen={openChat} onDismiss={dismissGreeting} />}
      <SupportLauncher
        ref={launcher}
        isOpen={open}
        unread={!greeted}
        controls={panelId}
        onToggle={() => (open ? close() : openChat())}
      />
    </>
  );
}
