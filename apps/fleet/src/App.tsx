import { useState, useCallback, useEffect, useRef } from "react";
import { useSupabaseRealtime } from "./hooks/useSupabaseRealtime";
import { useSimulation } from "./hooks/useSimulation";
import { Sidebar } from "./components/Sidebar";
import { FleetMap } from "./components/FleetMap";
import { PackageIcon } from "./components/ui/Icon";
import type { LogEntry, LogType } from "./types";
import { orderRef } from "@nexus/domain";
import { env } from "./lib/env";
import { shipmentLabel, trackingProgress } from "./lib/shipmentStatus";
import { positionLabel } from "./lib/telemetryChannel";
import { useShipmentStatus } from "./hooks/useShipmentStatus";
import { useTrackedTrip } from "./hooks/useTrackedTrip";

let logIdCounter = 0;

function App() {
  const [alertsLog, setAlertsLog] = useState<LogEntry[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const urlParams = new URLSearchParams(window.location.search);
  const trackingId = urlParams.get("tracking_id") || null;

  const shipmentStatus = useShipmentStatus(trackingId);

  const addLog = useCallback((msg: string, type: LogType = "info") => {
    const time = new Date().toLocaleTimeString();
    setAlertsLog((prev) => [{ id: ++logIdCounter, time, msg, type }, ...prev]);
  }, []);

  const { truckPosition, lastPosition, isDeviated, showPosition, resetPosition, resetDeviation } =
    useSupabaseRealtime(addLog, trackingId);

  const { isSimulating, isFinished, resumeIndex, startSimulation, toggleSimulation, stopSimulation } =
    useSimulation(addLog, trackingId);

  useTrackedTrip(trackingId, shipmentStatus, {
    start: startSimulation,
    stop: stopSimulation,
    showPosition,
  });

  const progress = trackingProgress(shipmentStatus, { isSimulating, isFinished });

  const handleToggle = () => {
    if (!isSimulating && resumeIndex === 0) {
      setAlertsLog([]);
      resetDeviation();
    }
    toggleSimulation();
  };

  const handleReset = () => {
    stopSimulation();
    resetPosition();
    setAlertsLog([]);
  };

  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const menuToggleRef = useRef<HTMLButtonElement>(null);
  const wasSidebarOpenRef = useRef(false);

  useEffect(() => {
    if (!sidebarOpen) {
      if (wasSidebarOpenRef.current) {
        wasSidebarOpenRef.current = false;
        menuToggleRef.current?.focus();
      }
      return;
    }
    wasSidebarOpenRef.current = true;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeSidebar();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [sidebarOpen, closeSidebar]);
  
  const isCustomerMode = trackingId !== null;

  return (
    <div className="app-layout">
      
      {/* 1. MODO ADMIN: Solo mostramos el botón del menú si NO es un cliente */}
      {!sidebarOpen && !isCustomerMode && (
        <button
          ref={menuToggleRef}
          type="button"
          className="menu-toggle"
          onClick={() => setSidebarOpen(true)}
          aria-label="Abrir menú"
          aria-expanded={sidebarOpen}
          aria-controls="fleet-sidebar"
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            aria-hidden="true"
            focusable="false"
          >
            <line x1="3" y1="6" x2="21" y2="6" />
            <line x1="3" y1="12" x2="21" y2="12" />
            <line x1="3" y1="18" x2="21" y2="18" />
          </svg>
        </button>
      )}

      {/* 2. MODO ADMIN: El Sidebar completo solo se renderiza para administradores */}
      {!isCustomerMode && (
        <>
          <div
            className={`sidebar-overlay ${sidebarOpen ? "open" : ""}`}
            aria-hidden="true"
            onClick={closeSidebar}
          />
          <Sidebar
            isSimulating={isSimulating}
            alertsLog={alertsLog}
            onToggle={handleToggle}
            onReset={handleReset}
            isOpen={sidebarOpen}
            onClose={closeSidebar}
          />
        </>
      )}

      <main className="main-content">
        {/* 3. MODO CLIENTE: Una tarjeta flotante bonita y de solo lectura */}
        {isCustomerMode && (
          <section className="tracking-card" aria-labelledby="tracking-title">
            <h1 className="tracking-card__title" id="tracking-title">
              <PackageIcon className="icon--inline" /> Rastreo de Envío
            </h1>
            <p className="tracking-card__ref">
              Pedido Ref: <strong className="fig">{orderRef(trackingId)}</strong>
            </p>
            <p className="tracking-card__shipment">
              Envío: <strong>{shipmentLabel(shipmentStatus)}</strong>
            </p>
            <p className="tracking-card__shipment">
              Última posición: <strong>{positionLabel(lastPosition)}</strong>
            </p>
            <div className={`tracking-card__status tracking-card__status--${progress.tone}`} role="status" aria-live="polite">
              <span className="tracking-card__label">{progress.label}</span>
            </div>
            <a className="tracking-card__link" href={env.STORE_URL}>
              Volver a la tienda
            </a>
          </section>
        )}

        {/* El mapa es común para ambos modos */}
        <FleetMap truckPosition={truckPosition} isDeviated={isDeviated} />
      </main>
    </div>
  );
}

export default App;