import { useCallback, useEffect, useRef, useState } from "react";
import { env } from "../lib/env";
import { getRoutePoints } from "../lib/route";
import type { AddLog } from "../types";

const TELEMETRY_INGEST_URL = env.TELEMETRY_INGEST_URL;
const MAX_RETRIES = 3;
const PING_INTERVAL_MS = 2000;
const REQUEST_TIMEOUT_MS = 10_000;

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

function isRetryableHttpStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 425 || status === 429;
}

class PermanentHttpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentHttpError";
  }
}

/** Sin respuesta a tiempo cuenta como fallo: una petición colgada pararía el viaje. */
async function fetchWithTimeout(url: string, options: RequestInit, abortSignal?: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(abortSignal?.reason ?? new DOMException("Aborted", "AbortError"));
  if (abortSignal) {
    if (abortSignal.aborted) onAbort();
    else abortSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`sin respuesta en ${REQUEST_TIMEOUT_MS / 1000} s`)),
    REQUEST_TIMEOUT_MS,
  );
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    abortSignal?.removeEventListener("abort", onAbort);
  }
}

/** Reintenta con backoff; devuelve false si el viaje se cancela antes de que se acepte. */
async function postWithRetry(
  url: string,
  options: RequestInit,
  signal: AbortSignal,
  hardSignal: AbortSignal,
  onAttempt: () => void,
): Promise<boolean> {
  for (let attempt = 1; !signal.aborted && !hardSignal.aborted; attempt++) {
    try {
      onAttempt();
      const response = await fetchWithTimeout(url, options, hardSignal);
      if (response.ok) return true;
      const errMsg = `HTTP ${response.status} ${response.statusText}`;
      if (!isRetryableHttpStatus(response.status)) throw new PermanentHttpError(errMsg);
      throw new Error(errMsg);
    } catch (err) {
      if (hardSignal.aborted) return false;
      if (err instanceof PermanentHttpError || attempt === MAX_RETRIES) throw err;
    }
    await sleep(1000 * Math.pow(2, attempt - 1), signal);
  }
  return false;
}

export function useSimulation(addLog: AddLog, trackingId: string | null) {
  const [isSimulating, setIsSimulating] = useState(false);
  const [isFinished, setIsFinished] = useState(false);
  const [resumeIndex, setResumeIndex] = useState(0);
  // Un solo viaje a la vez: cancelar su AbortController corta el bucle y sus esperas.
  const runRef = useRef<AbortController | null>(null);
  // Cancelación dura (reset o desmontaje): aborta también la petición HTTP en vuelo.
  const hardAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  // Un reset cambia el objeto: un envío en vuelo del viaje anterior ya no mueve el nuevo.
  const tripRef = useRef({ next: 0 });
  const sendingRef = useRef<Promise<void>>(Promise.resolve());
  const lastSentAtRef = useRef(0);

  const activeTruckId = trackingId || env.TRUCK_ID;

  const cancelRun = useCallback((abortInFlight = false) => {
    runRef.current?.abort();
    runRef.current = null;
    if (abortInFlight) {
      hardAbortRef.current?.abort();
      hardAbortRef.current = null;
    }
    if (mountedRef.current) setIsSimulating(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRun(true);
    };
  }, [cancelRun]);

  const sendPoint = useCallback(
    async (index: number, signal: AbortSignal, hardSignal: AbortSignal) => {
      const trip = tripRef.current;
      const points = getRoutePoints();
      const point = points[index];
      if (!point) return;
      const [lat, lon] = point;

      try {
        const accepted = await postWithRetry(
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
          signal,
          hardSignal,
          () => {
            lastSentAtRef.current = Date.now();
          },
        );
        // Cancelado sin aceptar: el punto queda pendiente para la reanudación.
        if (!accepted) return;
      } catch (error) {
        if (mountedRef.current && !hardSignal.aborted) {
          addLog(
            `Ping ${index + 1}/${points.length} — Error de red tras ${MAX_RETRIES} intentos: ${error instanceof Error ? error.message : String(error)}`,
            "warning",
          );
        }
      }
      trip.next = index + 1;
      if (mountedRef.current && !hardSignal.aborted && trip === tripRef.current) {
        setResumeIndex(trip.next);
      }
    },
    [addLog, activeTruckId],
  );

  const startSimulation = useCallback(
    async (fromIndex?: number) => {
      runRef.current?.abort();
      const run = new AbortController();
      runRef.current = run;
      const hard = new AbortController();
      hardAbortRef.current = hard;
      if (fromIndex !== undefined) tripRef.current = { next: fromIndex };
      const trip = tripRef.current;
      setIsSimulating(true);
      setIsFinished(false);

      // La pausa no aborta la petición en curso: se espera (como mucho el timeout) para no repetir su punto.
      await sendingRef.current;
      if (run.signal.aborted) return;

      const total = getRoutePoints().length;
      if (trip.next === 0) {
        addLog("Telemetría activada. Viaje iniciado desde Toledo.", "success");
      } else if (trip.next < total) {
        addLog(`Viaje reanudado desde el punto ${trip.next + 1}/${total}.`, "info");
      }

      while (trip.next < total) {
        // El ritmo se respeta aunque se pause y reanude seguido, o haya reintentos.
        const wait = lastSentAtRef.current + PING_INTERVAL_MS - Date.now();
        if (wait > 0) await sleep(wait, run.signal);
        if (run.signal.aborted) return;

        sendingRef.current = sendPoint(trip.next, run.signal, hard.signal);
        await sendingRef.current;
        if (run.signal.aborted) return;
      }

      if (!mountedRef.current) return;
      addLog("Destino alcanzado: Peligros (Granada). Vehículo estacionado.", "success");
      runRef.current = null;
      tripRef.current = { next: 0 };
      setResumeIndex(0);
      setIsSimulating(false);
      setIsFinished(true);
    },
    [addLog, sendPoint],
  );

  const toggleSimulation = useCallback(() => {
    if (runRef.current) {
      cancelRun(false);
      setResumeIndex(tripRef.current.next);
      addLog("Viaje pausado por el operador.", "info");
      return;
    }
    void startSimulation();
  }, [addLog, cancelRun, startSimulation]);

  const stopSimulation = useCallback(() => {
    cancelRun(true);
    setIsFinished(false);
    tripRef.current = { next: 0 };
    setResumeIndex(0);
  }, [cancelRun]);

  return { isSimulating, isFinished, resumeIndex, startSimulation, toggleSimulation, stopSimulation };
}
