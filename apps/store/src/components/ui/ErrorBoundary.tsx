import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "./Button";

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Error inesperado en la tienda:", error, info.componentStack);
  }

  override render() {
    if (this.state.hasError) {
      return (
        <main className="container checkout-empty">
          <h1>Algo salió mal</h1>
          <p>No hemos podido mostrar esta página. Recarga para intentarlo de nuevo.</p>
          <Button variant="primary" onClick={() => window.location.reload()}>
            Recargar página
          </Button>
        </main>
      );
    }
    return this.props.children;
  }
}
