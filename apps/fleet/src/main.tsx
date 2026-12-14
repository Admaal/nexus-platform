import { StrictMode, Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import '@nexus/ui/tokens.css'
import '@nexus/ui/base.css'
import "./index.css";
import { validateEnv } from "./lib/env";
import App from "./App";
import { Approvals } from "./approvals/Approvals";
import { SettingsIcon } from "./components/ui/Icon";

// H6: Validar env UNA sola vez antes de montar React.
// Si falla, el Error Boundary captura el error y muestra pantalla útil.
validateEnv();

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (this.state.error) {
      return (
        <div className="config-error">
          <div className="config-error__sheet">
            <div className="config-error__head">
              <SettingsIcon className="error-icon" />
              <div>
                <h1 className="config-error__title">Error de configuración</h1>
                <p className="config-error__meta">NexusLogistics, panel de flota</p>
              </div>
            </div>
            <pre className="config-error__message">{this.state.error.message}</pre>
            <p className="config-error__hint">
              La aplicación no puede iniciarse sin estas variables. Consulta el{" "}
              <code>README.md</code> para más información.
            </p>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("No se encontró el elemento #root");

createRoot(rootElement).render(
  <StrictMode>
    <ErrorBoundary>
      {/* /aprobaciones: la cola del operador (ADR 0016). Sin router: el panel tiene dos vistas. */}
      {window.location.pathname.replace(/\/+$/, "") === "/aprobaciones" ? <Approvals /> : <App />}
    </ErrorBoundary>
  </StrictMode>,
);
