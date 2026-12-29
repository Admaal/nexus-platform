import { useState, useCallback, useEffect, useRef } from "react";
import { isUuid, orderRef } from "@nexus/domain";
import { useSupabaseRealtime } from "./hooks/useSupabaseRealtime";
import { useSimulation } from "./hooks/useSimulation";
import { Sidebar } from "./components/Sidebar";
import { FleetMap } from "./components/FleetMap";
import { MenuIcon, PackageIcon } from "./components/ui/Icon";
import type { LogEntry, LogType } from "./types";
import { env } from "./lib/env";
import { shipmentLabel, trackingProgress } from "./lib/shipmentStatus";
import { positionLabel } from "./lib/telemetryChannel";
import { useShipmentStatus } from "./hooks/useShipmentStatus";
import { useTrackedTrip } from "./hooks/useTrackedTrip";

const MAX_LOG_ENTRIES = 200;
let logIdCounter = 0;

function App() {
  const [alertsLog, setAlertsLog] = useState<LogEntry[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  const urlParams = new URLSearchParams(window.location.search);
  const hasTrackingParam = urlParams.has("tracking_id");
  const normalizedTrackingId = urlParams.get("tracking_id")?.trim().toLowerCase() ?? "";
  const invalidTrackingId = hasTrackingParam && !isUuid(normalizedTrackingId);
  const trackingId = hasTrackingParam && !invalidTrackingId ? normalizedTrackingId : null;

  const shipment = useShipmentStatus(trackingId);
  const shipmentStatus = shipment.status;
  const isTerminalShipment = shipmentStatus === "DELIVERED" || shipmentStatus === "CANCELLED";

  const addLog = useCallback((msg: string, type: LogType = "info") => {
    const time = new Date().toLocaleTimeString();
    setAlertsLog((prev) => [{ id: ++logIdCounter, time, msg, type }, ...prev.slice(0, MAX_LOG_ENTRIES - 1)]);
  }, []);

  const { truckPosition, lastPosition, isDeviated, connectionState, showPosition, resetPosition, resetDeviation } =
    useSupabaseRealtime(addLog, trackingId, !invalidTrackingId && !isTerminalShipment);

  const { isSimulating, isFinished, hasStarted, startSimulation, toggleSimulation, stopSimulation } =
    useSimulation(addLog, trackingId);

  useTrackedTrip(trackingId, shipmentStatus, {
    start: startSimulation,
    stop: stopSimulation,
    showPosition,
  });

  const progress = trackingProgress(shipmentStatus, { isSimulating, isFinished }, shipment.kind);

  useEffect(() => {
    if (invalidTrackingId) {
      document.title = "Enlace no válido | Nexus Flota";
    } else if (trackingId !== null) {
      document.title = `Seguimiento #${orderRef(trackingId)} | Nexus Flota`;
    } else {
      document.title = "Panel de flota | Nexus Flota";
    }
  }, [invalidTrackingId, trackingId]);

  const handleToggle = useCallback(() => {
    if (!isSimulating && !hasStarted) {
      setAlertsLog([]);
      resetDeviation();
    }
    toggleSimulation();
  }, [isSimulating, hasStarted, resetDeviation, toggleSimulation]);

  const handleReset = useCallback(() => {
    stopSimulation();
    resetPosition();
    setAlertsLog([]);
  }, [stopSimulation, resetPosition]);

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

    // Al ensanchar a escritorio (> 40rem) desaparecen el overlay y el botón de cierre: cerramos el cajón para no atrapar <main inert>.
    const mql = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 40rem)") : null;
    const onViewportChange = (event: MediaQueryListEvent) => {
      if (!event.matches) closeSidebar();
    };
    mql?.addEventListener("change", onViewportChange);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      mql?.removeEventListener("change", onViewportChange);
    };
  }, [sidebarOpen, closeSidebar]);

  const isCustomerMode = hasTrackingParam;
  const vehicleLabel = trackingId
    ? `Pedido ${orderRef(trackingId)}`
    : env.TRUCK_ID
      ? `Vehículo ${env.TRUCK_ID}`
      : "Vehículo en ruta";

  const shipmentStatusText =
    shipment.kind === "not-found"
      ? "Pedido no encontrado"
      : shipment.kind === "error"
        ? "Error al consultar el envío"
        : shipmentLabel(shipmentStatus);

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
          <MenuIcon />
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

      <main className="main-content" inert={sidebarOpen && !isCustomerMode}>
        {/* 3. MODO CLIENTE: Enlace inválido o tarjeta de seguimiento de solo lectura */}
        {invalidTrackingId && (
          <section className="tracking-card" aria-labelledby="tracking-title">
            <h1 className="tracking-card__title" id="tracking-title">
              <PackageIcon className="icon--inline" /> Enlace de seguimiento no válido
            </h1>
            <p className="tracking-card__shipment" role="alert">
              El identificador del pedido no tiene un formato válido. Comprueba el enlace desde tus pedidos.
            </p>
            <a className="tracking-card__link" href={env.STORE_URL}>
              Volver a la tienda
            </a>
          </section>
        )}

        {trackingId !== null && (
          <section className="tracking-card" aria-labelledby="tracking-title">
            <h1 className="tracking-card__title" id="tracking-title">
              <PackageIcon className="icon--inline" /> Rastreo de Envío
            </h1>
            <p className="tracking-card__ref">
              Pedido Ref: <strong className="fig">{orderRef(trackingId)}</strong>
            </p>
            <p className="tracking-card__shipment">
              Envío: <strong>{shipmentStatusText}</strong>
            </p>
            <p className="tracking-card__shipment">
              Última posición: <strong>{positionLabel(lastPosition)}</strong>
            </p>
            <div className={`tracking-card__status tracking-card__status--${progress.tone}`} role="status" aria-live="polite">
              <span className="tracking-card__label">{progress.label}</span>
            </div>
            {!isTerminalShipment && connectionState === "error" && (
              <p className="tracking-card__realtime-warn" role="status">
                Conexión en tiempo real interrumpida. Los cambios pueden tardar unos segundos.
              </p>
            )}
            <a className="tracking-card__link" href={env.STORE_URL}>
              Volver a la tienda
            </a>
          </section>
        )}

        {/* El mapa es común para ambos modos */}
        <FleetMap truckPosition={truckPosition} isDeviated={isDeviated} vehicleLabel={vehicleLabel} />
      </main>
    </div>
  );
}

export default App;
