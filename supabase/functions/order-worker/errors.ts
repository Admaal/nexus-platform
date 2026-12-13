// Sin dependencias npm: Vitest lo carga en los tests del worker.
import { classifyHttpStatus, type ErrorClass } from "../../../packages/domain/src/events.ts";

/** Error de un paso con su clasificación (transitorio = reintentar, permanente = DLQ). */
export class StepError extends Error {
  readonly errorClass: ErrorClass;

  constructor(message: string, errorClass: ErrorClass) {
    super(message);
    this.name = "StepError";
    this.errorClass = errorClass;
  }
}

export function errorFromStatus(context: string, status: number, detail = ""): StepError {
  return new StepError(`${context}: HTTP ${status} ${detail}`.trim(), classifyHttpStatus(status));
}
