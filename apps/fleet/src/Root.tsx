import { Component, lazy, Suspense, type ReactNode } from "react";
import { SettingsIcon } from "./components/ui/Icon";
import { ConfigError, validateEnv } from "./lib/env";

const App = lazy(() => import("./App"));
const Approvals = lazy(() =>
  import("./approvals/Approvals").then((m) => ({ default: m.Approvals })),
);

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (this.state.error) {
      const isConfig = this.state.error instanceof ConfigError;
      return (
        <main className="config-error">
          <div className="config-error__sheet">
            <div className="config-error__head">
              <SettingsIcon className="error-icon" />
              <div>
                <h1 className="config-error__title">
                  {isConfig ? "Error de configuración" : "Error inesperado"}
                </h1>
                <p className="config-error__meta">NexusLogistics, panel de flota</p>
              </div>
            </div>
            {isConfig ? (
              <>
                <pre className="config-error__message">{this.state.error.message}</pre>
                <p className="config-error__hint">
                  La aplicación no puede iniciarse sin estas variables. Consulta el{" "}
                  <code>README.md</code> para más información.
                </p>
              </>
            ) : (
              <>
                <p className="config-error__hint">
                  No se pudo cargar el panel. Recarga la página o inténtalo más tarde.
                </p>
                <button
                  type="button"
                  className="btn-primary btn-start config-error__reload"
                  onClick={() => window.location.reload()}
                >
                  Recargar página
                </button>
              </>
            )}
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}

interface FleetRootProps {
  validate?: () => void;
  pathname?: string;
}

function ValidatedView({ validate = validateEnv, pathname }: FleetRootProps) {
  validate();
  const current = (pathname ?? window.location.pathname).replace(/\/+$/, "");
  // /aprobaciones: la cola del operador (ADR 0016). Sin router: el panel tiene dos vistas.
  return (
    <Suspense fallback={<main className="config-error" role="status">Cargando panel…</main>}>
      {current === "/aprobaciones" ? <Approvals /> : <App />}
    </Suspense>
  );
}

export function FleetRoot(props: FleetRootProps) {
  return (
    <ErrorBoundary>
      <ValidatedView {...props} />
    </ErrorBoundary>
  );
}
