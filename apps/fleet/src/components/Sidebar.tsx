import { useEffect, useRef } from "react";
import { ControlPanel } from "./ControlPanel";
import { EventConsole } from "./EventConsole";
import { CloseIcon, TruckIcon } from "./ui/Icon";

import type { LogEntry } from "../types";

interface SidebarProps {
  isSimulating: boolean;
  alertsLog: LogEntry[];
  onToggle: () => void;
  onReset: () => void;
  isOpen: boolean;
  onClose: () => void;
}

/** Barra lateral. En móvil actúa como drawer con la clase `.open`. */
export function Sidebar({ isSimulating, alertsLog, onToggle, onReset, isOpen, onClose }: SidebarProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (isOpen) closeBtnRef.current?.focus();
  }, [isOpen]);

  return (
    <aside id="fleet-sidebar" className={`sidebar ${isOpen ? "open" : ""}`} aria-label="Panel de control de flota">
      <div className="sidebar-header">
        <TruckIcon className="sidebar-logo__icon" />
        <div>
          <h1 className="sidebar-title">
            Nexus<span className="sidebar-title__product">Logistics</span>
          </h1>
          <p className="sidebar-subtitle">Control Central</p>
        </div>
        <button ref={closeBtnRef} type="button" className="sidebar-close-btn" onClick={onClose} aria-label="Cerrar menú">
          <CloseIcon />
        </button>
      </div>

      <ControlPanel
        isSimulating={isSimulating}
        onToggle={onToggle}
        onReset={onReset}
      />

      <EventConsole alertsLog={alertsLog} />
    </aside>
  );
}
