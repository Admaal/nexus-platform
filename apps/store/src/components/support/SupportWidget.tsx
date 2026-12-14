import { useCallback, useId, useRef, useState } from "react";
import type { SupportChat } from "../../hooks/useSupportChat";
import { SupportChatPanel } from "./SupportChatPanel";
import { SupportLauncher } from "./SupportLauncher";

/** Botón flotante y ventana de chat. Al cerrar, el foco vuelve al botón. */
export function SupportWidget({ chat }: { chat: SupportChat }) {
  const [open, setOpen] = useState(false);
  const launcher = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  const close = useCallback(() => {
    setOpen(false);
    launcher.current?.focus();
  }, []);

  return (
    <>
      <SupportChatPanel id={panelId} isOpen={open} onClose={close} chat={chat} />
      <SupportLauncher ref={launcher} isOpen={open} controls={panelId} onToggle={() => (open ? close() : setOpen(true))} />
    </>
  );
}
