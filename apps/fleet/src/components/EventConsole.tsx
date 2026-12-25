import { memo } from "react";
import { AlertIcon, CheckIcon, InfoIcon } from "./ui/Icon";
import type { LogEntry, LogType } from "../types";

function getLogStyle(type: LogType) {
  switch (type) {
    case "warning":
      return { tone: "warning", label: "Alerta", Icon: AlertIcon };
    case "success":
      return { tone: "success", label: "Sistema", Icon: CheckIcon };
    default:
      return { tone: "info", label: "Info", Icon: InfoIcon };
  }
}

/** Consola de eventos en tiempo real. */
export const EventConsole = memo(function EventConsole({ alertsLog }: { alertsLog: LogEntry[] }) {
  return (
    <div className="event-console">
      <div className="event-console-header">
        <h2 className="event-console-title">Consola de Eventos</h2>
      </div>

      <div className="event-console-list" role="log" aria-live="polite" aria-label="Consola de eventos de flota">
        {alertsLog.length === 0 ? (
          <p className="event-empty">Sistemas listos…</p>
        ) : (
          alertsLog.map((log) => {
            const s = getLogStyle(log.type);
            const LogIcon = s.Icon;
            return (
              <div key={log.id} className={`event-item event-item--${s.tone}`}>
                <div className="event-item-header">
                  <span className="event-label">
                    <LogIcon className="icon--inline" />
                    {s.label}
                  </span>
                  <span className="event-time fig">{log.time}</span>
                </div>
                <p className="event-msg">{log.msg}</p>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});
