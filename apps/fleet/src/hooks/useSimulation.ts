import { useCallback, useEffect, useRef, useState } from "react";
import { env } from "../lib/env";
import { getRoutePoints } from "../lib/route";
import type { AddLog } from "../types";

const TELEMETRY_INGEST_URL = env.TELEMETRY_INGEST_URL;
const MAX_RETRIES = 3;
const PING_INTERVAL_MS = 2000;

/** Espera `ms`; termina antes si se cancela el viaje. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** Reintenta con backoff; deja de reintentar si se cancela el viaje. */
async function postWithRetry(url: string, options: RequestInit, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; !signal.aborted; attempt++) {
    try {
      const response = await fetch(url, options);
      if (response.ok) return;
      throw new Error(`HTTP ${response.status} ${response.statusText}`);
    } catch (err) {
      if (attempt === MAX_RETRIES) throw err;
    }
    await sleep(1000 * Math.pow(2, attempt - 1), signal);
  }
}

export function useSimulation(addLog: AddLog, trackingId: string | null) {
  const [isSimulating, setIsSimulating] = useState(false);
  const [isFinished, setIsFinished] = useState(false);
  const [resumeIndex, setResumeIndex] = useState(0);
  // Un solo viaje a la vez: cancelar su AbortController corta el bucle y sus esperas.
  const runRef = useRef<AbortController | null>(null);
  const nextIndexRef = useRef(0);
  const lastSentAtRef = useRef(0);

  const activeTruckId = trackingId || env.TRUCK_ID;

  const cancelRun = useCallback(() => {
    runRef.current?.abort();
    runRef.current = null;
    setIsSimulating(false);
  }, []);

  useEffect(() => cancelRun, [cancelRun]);

  const startSimulation = useCallback(
    async (fromIndex: number = nextIndexRef.current) => {
      runRef.current?.abort();
      const run = new AbortController();
      runRef.current = run;
      setIsSimulating(true);
      setIsFinished(false);

      const points = getRoutePoints();
      nextIndexRef.current = fromIndex;
      if (fromIndex === 0) {
        addLog("Telemetría activada. Viaje iniciado desde Toledo.", "success");
      } else if (fromIndex < points.length) {
        addLog(`Viaje reanudado desde el punto ${fromIndex + 1}/${points.length}.`, "info");
      }

      for (let i = fromIndex; i < points.length; i++) {
        // El ritmo se respeta aunque se pause y reanude seguido.
        const wait = lastSentAtRef.current + PING_INTERVAL_MS - Date.now();
        if (wait > 0) await sleep(wait, run.signal);
        const point = points[i];
        if (run.signal.aborted || !point) return;

        const [lat, lon] = point;
        lastSentAtRef.current = Date.now();
        nextIndexRef.current = i + 1;

        try {
          await postWithRetry(
            TELEMETRY_INGEST_URL,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                truck_id: activeTruckId,
                location: { lon, lat },
                timestamp: new Date().toISOString(),
              }),
            },
            run.signal,
          );
        } catch (error) {
          addLog(
            `Ping ${i + 1}/${points.length} — Error de red tras ${MAX_RETRIES} intentos: ${error instanceof Error ? error.message : String(error)}`,
            "warning",
          );
        }
        if (run.signal.aborted) return;
      }

      addLog("Destino alcanzado: Peligros (Granada). Vehículo estacionado.", "success");
      runRef.current = null;
      nextIndexRef.current = 0;
      setResumeIndex(0);
      setIsSimulating(false);
      setIsFinished(true);
    },
    [addLog, activeTruckId],
  );

  const toggleSimulation = useCallback(() => {
    if (runRef.current) {
      cancelRun();
      setResumeIndex(nextIndexRef.current);
      addLog("Viaje pausado por el operador.", "info");
      return;
    }
    void startSimulation();
  }, [addLog, cancelRun, startSimulation]);

  const stopSimulation = useCallback(() => {
    cancelRun();
    setIsFinished(false);
    nextIndexRef.current = 0;
    setResumeIndex(0);
  }, [cancelRun]);

  return { isSimulating, isFinished, resumeIndex, startSimulation, toggleSimulation, stopSimulation };
}
