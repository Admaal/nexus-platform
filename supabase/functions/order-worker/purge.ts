// Purga de facturas en Storage con reintentos acotados y backoff exponencial (EF-A1).

import { retryDelaySeconds } from "../../../packages/domain/src/events.ts";
import { redact } from "../_shared/http.ts";

export const MAX_PURGE_ATTEMPTS = 10;
export const PURGE_BATCH_SIZE = 50;
const PURGE_BASE_BACKOFF_SECONDS = 60;
const PURGE_MAX_BACKOFF_SECONDS = 60 * 60 * 24;

export interface PurgeQueueRow {
  readonly path: string;
  readonly attempts: number;
}

export interface PurgeRetryUpdate {
  readonly path: string;
  readonly attempts: number;
  readonly nextRetryAt: string;
}

export interface InvoicePurgeDeps {
  readonly batchSize: number;
  readonly maxAttempts: number;
  now(): number;
  readDue(nowIso: string, maxAttempts: number, limit: number): Promise<{ data: PurgeQueueRow[] | null; error: { message: string } | null }>;
  removeStorage(paths: string[]): Promise<{ error: { message: string } | null }>;
  deleteQueued(paths: string[]): Promise<{ error: { message: string } | null }>;
  scheduleRetry(updates: PurgeRetryUpdate[]): Promise<{ error: { message: string } | null }>;
  log(level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>): void;
}

/** Borra de Storage las facturas vencidas; si falla Storage, pospone con backoff para no ciclar el cron cada minuto. */
export async function purgeInvoiceBatch(deps: InvoicePurgeDeps): Promise<number> {
  const nowMs = deps.now();
  const nowIso = new Date(nowMs).toISOString();
  const { data, error } = await deps.readDue(nowIso, deps.maxAttempts, deps.batchSize);
  if (error) {
    deps.log("warn", "purge.read_failed", { error: redact(error.message) });
    return 0;
  }

  const rows = data ?? [];
  if (rows.length === 0) return 0;
  const paths = rows.map((r) => r.path);

  const { error: removeError } = await deps.removeStorage(paths);
  if (removeError) {
    deps.log("warn", "purge.remove_failed", { error: redact(removeError.message), count: paths.length });
    const updates: PurgeRetryUpdate[] = rows.map((row) => {
      const nextAttempts = Math.max(0, Math.floor(row.attempts)) + 1;
      const delaySec = retryDelaySeconds(nextAttempts, PURGE_BASE_BACKOFF_SECONDS, PURGE_MAX_BACKOFF_SECONDS);
      return {
        path: row.path,
        attempts: nextAttempts,
        nextRetryAt: new Date(nowMs + delaySec * 1_000).toISOString(),
      };
    });
    const { error: retryErr } = await deps.scheduleRetry(updates);
    if (retryErr) {
      deps.log("warn", "purge.backoff_failed", { error: redact(retryErr.message), count: updates.length });
    }
    return 0;
  }

  const { error: deleteError } = await deps.deleteQueued(paths);
  if (deleteError) {
    deps.log("warn", "purge.ack_failed", { error: redact(deleteError.message), count: paths.length });
    return 0;
  }
  return paths.length;
}
