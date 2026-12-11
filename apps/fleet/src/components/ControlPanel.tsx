import { PlayIcon, RefreshIcon, StopIcon } from "./ui/Icon";

interface ControlPanelProps {
  isSimulating: boolean;
  onToggle: () => void;
  onReset: () => void;
}

/** Indicador de estado y botones de acción de la flota. */
export function ControlPanel({ isSimulating, onToggle, onReset }: ControlPanelProps) {
  return (
    <div className="control-panel">
      <div className="control-panel-header">
        <h2 className="control-panel-title">Estado de Flota</h2>
        <span className={`status-label ${isSimulating ? "active" : "inactive"}`} role="status">
          {isSimulating ? "En ruta" : "Detenido"}
        </span>
      </div>

      <div className="control-buttons">
        <button
          type="button"
          onClick={onToggle}
          className={`btn-primary ${isSimulating ? "btn-stop" : "btn-start"}`}
        >
          {isSimulating ? (
            <><StopIcon className="icon--inline" /> Parar Telemetría</>
          ) : (
            <><PlayIcon className="icon--inline" /> Iniciar Viaje</>
          )}
        </button>

        <button
          type="button"
          onClick={onReset}
          disabled={isSimulating}
          className={`btn-secondary ${isSimulating ? "disabled" : "enabled"}`}
        >
          <RefreshIcon className="icon--inline" /> Resetear Posición
        </button>
      </div>
    </div>
  );
}
