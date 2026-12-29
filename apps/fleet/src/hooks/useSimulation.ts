import { useCallback, useEffect, useRef, useState } from "react";
import { classifyHttpStatus } from "@nexus/domain";
import { env } from "../lib/env";
import { getRoutePoints } from "../lib/route";
import type { AddLog } from "../types";

const MAX_RETRIES = 3;
const PING_INTERVAL_MS = 2000;
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** Interpreta Retry-After (segundos o fecha HTTP), acotado para no colgar la simulación. */
export function parseRetryAfterMs(header: string | null, nowMs = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return Math.min(Math.max(seconds * 1_000, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  const delta = dateMs - nowMs;
  if (delta <= 0) return null;
  return Math.min(Math.max(delta, MIN_RETRY_AFTER_MS), MAX_RETRY_AFTER_MS);
}

/** Espera `ms`; termina antes si se cancela el viaje (pausa o parada dura). */
function sleep(ms: number, signal: AbortSignal, hardSignal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || hardSignal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      hardSignal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
    hardSignal?.addEventListener("abort", done);
  });
}

class PermanentHttpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentHttpError";
  }
}

class RetryableHttpError extends Error {
  readonly retryAfterMs: number | null;
  constructor(message: string, retryAfterMs: number | null = null) {
    super(message);
    this.name = "RetryableHttpError";
    this.retryAfterMs = retryAfterMs;
  }
}

/** Sin respuesta a tiempo cuenta como fallo: una petición colgada pararía el viaje. */
async function fetchWithTimeout(
  url: string,
  options: RequestInit,
  inFlight: Set<AbortController>,
  abortSignal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  inFlight.add(controller);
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
    inFlight.delete(controller);
  }
}

/** Reintenta con backoff (o Retry-After en 429); devuelve false si el viaje se cancela antes de que se acepte. */
async function postWithRetry(
  url: string,
  options: RequestInit,
  signal: AbortSignal,
  hardSignal: AbortSignal,
  inFlight: Set<AbortController>,
  onAttempt: () => void,
): Promise<boolean> {
  for (let attempt = 1; !signal.aborted && !hardSignal.aborted; attempt++) {
    let retryDelayMs = 1000 * Math.pow(2, attempt - 1);
    try {
      onAttempt();
      const response = await fetchWithTimeout(url, options, inFlight, hardSignal);
      if (response.ok) return true;
      const errMsg = `HTTP ${response.status} ${response.statusText}`.trim();
      if (classifyHttpStatus(response.status) === "permanent") throw new PermanentHttpError(errMsg);
      const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers?.get("Retry-After") ?? null) : null;
      throw new RetryableHttpError(errMsg, retryAfterMs);
    } catch (err) {
      if (hardSignal.aborted) return false;
      if (err instanceof PermanentHttpError || attempt === MAX_RETRIES) throw err;
      if (err instanceof RetryableHttpError && err.retryAfterMs !== null) {
        retryDelayMs = err.retryAfterMs;
      }
    }
    await sleep(retryDelayMs, signal, hardSignal);
  }
  return false;
}

export function useSimulation(addLog: AddLog, trackingId: string | null) {
  const [isSimulating, setIsSimulating] = useState(false);
  const [isFinished, setIsFinished] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [resumeIndex, setResumeIndex] = useState(0);
  // Un solo viaje a la vez: cancelar su AbortController corta el bucle y sus esperas.
  const runRef = useRef<AbortController | null>(null);
  // Cancelación dura (reset o desmontaje): conserva todos los controladores activos para abortarlos en pause->resume->stop.
  const hardAbortsRef = useRef<Set<AbortController>>(new Set());
  const inFlightAbortsRef = useRef<Set<AbortController>>(new Set());
  const mountedRef = useRef(true);
  // Un reset cambia el objeto: un envío en vuelo del viaje anterior ya no mueve el nuevo.
  const tripRef = useRef({ next: 0 });
  const sendingRef = useRef<Promise<void>>(Promise.resolve());
  const lastSentAtRef = useRef(0);

  const activeTruckId = trackingId || env.TRUCK_ID || "";
  const [trackedTruckId, setTrackedTruckId] = useState(activeTruckId);

  if (trackedTruckId !== activeTruckId) {
    setTrackedTruckId(activeTruckId);
    setIsSimulating(false);
    setIsFinished(false);
    setHasStarted(false);
    setResumeIndex(0);
  }

  const cancelRun = useCallback((abortInFlight = false) => {
    runRef.current?.abort();
    runRef.current = null;
    if (abortInFlight) {
      for (const ctrl of hardAbortsRef.current) ctrl.abort();
      hardAbortsRef.current.clear();
      for (const ctrl of inFlightAbortsRef.current) ctrl.abort();
      inFlightAbortsRef.current.clear();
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

  // Si cambia el camión/pedido activo, abortamos cualquier simulación anterior.
  const prevTruckIdRef = useRef(activeTruckId);
  useEffect(() => {
    if (prevTruckIdRef.current !== activeTruckId) {
      prevTruckIdRef.current = activeTruckId;
      cancelRun(true);
      tripRef.current = { next: 0 };
    }
  }, [activeTruckId, cancelRun]);

  const sendPoint = useCallback(
    async (index: number, signal: AbortSignal, hardSignal: AbortSignal): Promise<"ok" | "aborted" | "stop"> => {
      const trip = tripRef.current;
      const points = getRoutePoints();
      const point = points[index];
      if (!point) return "ok";
      const [lat, lon] = point;
      const isLastPoint = index === points.length - 1;

      try {
        const accepted = await postWithRetry(
          env.TELEMETRY_INGEST_URL ?? "",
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
          inFlightAbortsRef.current,
          () => {
            lastSentAtRef.current = Date.now();
          },
        );
        // Cancelado sin aceptar: el punto queda pendiente para la reanudación.
        if (!accepted) return "aborted";
      } catch (error) {
        if (error instanceof PermanentHttpError) {
          if (mountedRef.current && !hardSignal.aborted) {
            addLog(`Ping ${index + 1}/${points.length} — Error permanente: ${error.message}. Simulación detenida.`, "warning");
          }
          return "stop";
        }
        if (mountedRef.current && !hardSignal.aborted) {
          addLog(
            `Ping ${index + 1}/${points.length} — Error de red tras ${MAX_RETRIES} intentos: ${error instanceof Error ? error.message : String(error)}`,
            "warning",
          );
        }
        if (isLastPoint) {
          // El último punto dispara la entrega en servidor: nunca marcamos el viaje finalizado si falló.
          if (mountedRef.current && !hardSignal.aborted && trip === tripRef.current) {
            setResumeIndex(index);
          }
          return "stop";
        }
      }
      trip.next = index + 1;
      if (mountedRef.current && !hardSignal.aborted && trip === tripRef.current) {
        setResumeIndex(trip.next);
      }
      return "ok";
    },
    [addLog, activeTruckId],
  );

  const startSimulation = useCallback(
    async (fromIndex?: number) => {
      runRef.current?.abort();
      const run = new AbortController();
      runRef.current = run;
      const hard = new AbortController();
      hardAbortsRef.current.add(hard);
      if (fromIndex !== undefined) tripRef.current = { next: fromIndex };
      const trip = tripRef.current;
      setIsSimulating(true);
      setIsFinished(false);
      setHasStarted(true);

      try {
        // La pausa no aborta la petición en curso: se espera (como mucho el timeout) para no repetir su punto.
        await sendingRef.current;
        if (run.signal.aborted || hard.signal.aborted) return;

        const total = getRoutePoints().length;
        if (trip.next === 0) {
          addLog("Telemetría activada. Viaje iniciado desde Toledo.", "success");
        } else if (trip.next < total) {
          addLog(`Viaje reanudado desde el punto ${trip.next + 1}/${total}.`, "info");
        }

        while (trip.next < total) {
          // El ritmo se respeta aunque se pause y reanude seguido, o haya reintentos.
          const wait = lastSentAtRef.current + PING_INTERVAL_MS - Date.now();
          if (wait > 0) await sleep(wait, run.signal, hard.signal);
          if (run.signal.aborted || hard.signal.aborted) return;

          const pending = sendPoint(trip.next, run.signal, hard.signal);
          sendingRef.current = pending.then(() => undefined);
          const outcome = await pending;
          if (run.signal.aborted || hard.signal.aborted) return;
          if (outcome === "stop") {
            if (runRef.current === run) runRef.current = null;
            if (mountedRef.current) setIsSimulating(false);
            return;
          }
        }

        if (!mountedRef.current || hard.signal.aborted) return;
        addLog("Destino alcanzado: Peligros (Granada). Vehículo estacionado.", "success");
        if (runRef.current === run) runRef.current = null;
        tripRef.current = { next: 0 };
        setResumeIndex(0);
        setHasStarted(false);
        setIsSimulating(false);
        setIsFinished(true);
      } finally {
        hardAbortsRef.current.delete(hard);
      }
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
    setHasStarted(false);
    tripRef.current = { next: 0 };
    setResumeIndex(0);
  }, [cancelRun]);

  return { isSimulating, isFinished, hasStarted, resumeIndex, startSimulation, toggleSimulation, stopSimulation };
}
