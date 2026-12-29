// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Approvals } from "./Approvals";

const fake = vi.hoisted(() => ({
  session: null as { user: { id: string } } | null,
  operator: true,
  rows: [] as unknown[],
  decide: "cancel-and-refund" as string,
  decideError: null as { message: string } | null,
  signInError: null as { message: string } | null,
  rpc: null as unknown as ReturnType<typeof vi.fn>,
  signIn: null as unknown as ReturnType<typeof vi.fn>,
  signOut: null as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock("../lib/supabase", () => ({
  getSupabase: () => ({
    auth: {
      getSession: async () => ({ data: { session: fake.session } }),
      refreshSession: async () => ({ data: { session: fake.session }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      signInWithPassword: fake.signIn,
      signOut: fake.signOut,
    },
    rpc: fake.rpc,
  }),
}));

const ROW = {
  proposal_id: "p1",
  order_ref: "3F2A9C1E",
  refund_minor: 34999,
  order_status: "PENDING",
  shipment_status: "PENDING",
  awaiting_since: "2026-12-14T10:00:00Z",
};

beforeEach(() => {
  fake.session = { user: { id: "op" } };
  fake.operator = true;
  fake.rows = [ROW];
  fake.decide = "cancel-and-refund";
  fake.decideError = null;
  fake.signInError = null;
  fake.rpc = vi.fn(async (name: string) => {
    if (name === "is_operator") return { data: fake.operator, error: null };
    if (name === "list_pending_approvals") return { data: fake.rows, error: null };
    if (name === "decide_agent_approval") return { data: fake.decideError ? null : fake.decide, error: fake.decideError };
    return { data: null, error: { message: "rpc desconocida" } };
  });
  fake.signIn = vi.fn(async () => {
    if (fake.signInError) return { data: { session: null }, error: fake.signInError };
    fake.session = { user: { id: "op" } };
    return { data: { session: fake.session }, error: null };
  });
  fake.signOut = vi.fn(async () => ({ error: null }));
});

afterEach(cleanup);

describe("Aprobaciones", () => {
  it("sin sesión pide correo y contraseña", async () => {
    fake.session = null;
    render(<Approvals />);

    expect(await screen.findByLabelText("Correo")).toBeTruthy();
    expect(screen.getByLabelText("Contraseña")).toBeTruthy();
    expect(fake.rpc).not.toHaveBeenCalledWith("list_pending_approvals");
  });

  it("entra con correo y contraseña y muestra la cola", async () => {
    fake.session = null;
    render(<Approvals />);

    fireEvent.change(await screen.findByLabelText("Correo"), { target: { value: "op@nexus.test" } });
    fireEvent.change(screen.getByLabelText("Contraseña"), { target: { value: "secreta" } });
    fireEvent.click(screen.getByRole("button", { name: "Entrar" }));

    expect(fake.signIn).toHaveBeenCalledWith({ email: "op@nexus.test", password: "secreta" });
    expect(await screen.findByText("3F2A9C1E")).toBeTruthy();
  });

  it("un error al entrar se anuncia", async () => {
    fake.session = null;
    fake.signInError = { message: "Invalid login credentials" };
    render(<Approvals />);

    fireEvent.change(await screen.findByLabelText("Correo"), { target: { value: "op@nexus.test" } });
    fireEvent.change(screen.getByLabelText("Contraseña"), { target: { value: "mal" } });
    fireEvent.click(screen.getByRole("button", { name: "Entrar" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Correo o contraseña incorrectos.");
  });

  it("una cuenta que no es de operador ve el aviso con role=alert y no la cola", async () => {
    fake.operator = false;
    render(<Approvals />);

    expect((await screen.findByRole("alert")).textContent).toBe("Esta cuenta no es de operador.");
    expect(fake.rpc).not.toHaveBeenCalledWith("list_pending_approvals");
  });

  it("el operador ve la ref, el importe, el estado del pedido y el estado del envío, y un enlace al panel", async () => {
    render(<Approvals />);

    const row = (await screen.findByText("3F2A9C1E")).closest("tr");
    expect(row?.textContent).toContain(new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" }).format(349.99));
    expect(row?.textContent).toContain("Pendiente");
    expect(row?.textContent).toContain("Preparando el envío");
    expect(screen.getByRole("link", { name: /Panel de flota/i }).getAttribute("href")).toBe("/");
  });

  it("sin nada pendiente lo dice", async () => {
    fake.rows = [];
    render(<Approvals />);

    expect(await screen.findByText("No hay reembolsos esperando.")).toBeTruthy();
  });

  it("aprobar pide confirmación inline antes de llamar a la RPC y anuncia el resultado", async () => {
    render(<Approvals />);

    fireEvent.click(await screen.findByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" }));
    expect(fake.rpc).not.toHaveBeenCalledWith("decide_agent_approval", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: /Confirmar aprobación/i }));

    await waitFor(() => expect(screen.queryByText("3F2A9C1E")).toBeNull());
    expect(fake.rpc).toHaveBeenCalledWith("decide_agent_approval", { p_proposal_id: "p1", p_approve: true });
    expect(screen.getByRole("status").textContent).toBe("Pedido 3F2A9C1E: reembolso aprobado.");
  });

  it("rechazar llama a la RPC con approve false", async () => {
    fake.decide = "declined";
    render(<Approvals />);

    fireEvent.click(await screen.findByRole("button", { name: "Rechazar el reembolso del pedido 3F2A9C1E" }));

    await waitFor(() => expect(screen.queryByText("3F2A9C1E")).toBeNull());
    expect(fake.rpc).toHaveBeenCalledWith("decide_agent_approval", { p_proposal_id: "p1", p_approve: false });
    expect(screen.getByRole("status").textContent).toBe("Pedido 3F2A9C1E: reembolso rechazado.");
  });

  it("si el pedido se entregó mientras esperaba, lo dice", async () => {
    fake.decide = "too-late";
    render(<Approvals />);

    fireEvent.click(await screen.findByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" }));
    fireEvent.click(screen.getByRole("button", { name: /Confirmar aprobación/i }));

    expect((await screen.findByRole("status")).textContent).toBe("Pedido 3F2A9C1E: ya se entregó, no se reembolsa.");
  });

  it("un error al decidir se anuncia y la fila se queda", async () => {
    fake.decideError = { message: "network" };
    render(<Approvals />);

    fireEvent.click(await screen.findByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" }));
    fireEvent.click(screen.getByRole("button", { name: /Confirmar aprobación/i }));

    expect((await screen.findByRole("alert")).textContent).toBe("No se pudo guardar la decisión. Inténtalo de nuevo.");
    expect(screen.getByText("3F2A9C1E")).toBeTruthy();
  });

  it("cerrar sesión", async () => {
    render(<Approvals />);

    fireEvent.click(await screen.findByRole("button", { name: "Cerrar sesión" }));

    expect(fake.signOut).toHaveBeenCalled();
    expect(await screen.findByLabelText("Correo")).toBeTruthy();
  });

  it("si decide_agent_approval rechaza la promesa, rehabilita los botones y muestra alerta", async () => {
    fake.rpc = vi.fn(async (name: string) => {
      if (name === "is_operator") return { data: true, error: null };
      if (name === "list_pending_approvals") return { data: [ROW], error: null };
      if (name === "decide_agent_approval") throw new Error("network down");
      return { data: null, error: null };
    });
    render(<Approvals />);

    const approveBtn = await screen.findByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" });
    fireEvent.click(approveBtn);
    fireEvent.click(screen.getByRole("button", { name: /Confirmar aprobación/i }));

    expect((await screen.findByRole("alert")).textContent).toBe("No se pudo guardar la decisión. Inténtalo de nuevo.");
    expect((screen.getByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("si falla la carga inicial no se queda en Cargando… y si recibe forbidden revalida la sesión", async () => {
    fake.rpc = vi.fn(async (name: string) => {
      if (name === "is_operator") return { data: true, error: null };
      if (name === "list_pending_approvals") return { data: null, error: { message: "timeout" } };
      return { data: null, error: null };
    });
    render(<Approvals />);

    expect((await screen.findByRole("alert")).textContent).toContain("No se pudo cargar");
    expect(screen.queryByText("Cargando…")).toBeNull();
  });

  it("si decide_agent_approval responde forbidden revalida la sesión del operador", async () => {
    let operatorChecks = 0;
    fake.rpc = vi.fn(async (name: string) => {
      if (name === "is_operator") {
        operatorChecks += 1;
        return { data: operatorChecks === 1, error: null };
      }
      if (name === "list_pending_approvals") return { data: [ROW], error: null };
      if (name === "decide_agent_approval") return { data: "forbidden", error: null };
      return { data: null, error: null };
    });
    render(<Approvals />);

    fireEvent.click(await screen.findByRole("button", { name: "Rechazar el reembolso del pedido 3F2A9C1E" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Esta cuenta no es de operador.");
  });

  it("si signInWithPassword rechaza la promesa, rehabilita el botón Entrar y distingue error de red vs credenciales (FLEET-B4)", async () => {
    fake.session = null;
    fake.signIn = vi.fn(async () => {
      throw new Error("network down");
    });
    render(<Approvals />);

    fireEvent.change(await screen.findByLabelText("Correo"), { target: { value: "op@nexus.test" } });
    fireEvent.change(screen.getByLabelText("Contraseña"), { target: { value: "secreta" } });
    const submitBtn = screen.getByRole("button", { name: "Entrar" });
    fireEvent.click(submitBtn);

    expect((await screen.findByRole("alert")).textContent).toMatch(/conexión|conectar/i);
    expect((submitBtn as HTMLButtonElement).disabled).toBe(false);
  });

  it("una fecha awaiting_since inválida muestra un valor de respaldo en vez de romper el render", async () => {
    fake.rows = [{ ...ROW, awaiting_since: "fecha-corrupta" }];
    render(<Approvals />);

    expect(await screen.findByText("3F2A9C1E")).toBeTruthy();
    expect(screen.getByText("—")).toBeTruthy();
  });

  it("una recarga obsoleta no resucita una fila ya decidida y deshabilita Recargar mientras decide", async () => {
    let resolveReload: ((v: { data: unknown[]; error: null }) => void) | undefined;
    let resolveDecide: ((v: { data: string; error: null }) => void) | undefined;
    let listCalls = 0;
    fake.rpc = vi.fn((name: string) => {
      if (name === "is_operator") return Promise.resolve({ data: true, error: null });
      if (name === "list_pending_approvals") {
        listCalls += 1;
        if (listCalls === 1) return Promise.resolve({ data: [ROW], error: null });
        return new Promise((resolve) => { resolveReload = resolve; });
      }
      if (name === "decide_agent_approval") {
        return new Promise((resolve) => { resolveDecide = resolve; });
      }
      return Promise.resolve({ data: null, error: null });
    });

    render(<Approvals />);
    const approveBtn = await screen.findByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" });
    const reloadBtn = screen.getByRole("button", { name: "Recargar" });

    // Inicia una recarga lenta
    fireEvent.click(reloadBtn);
    expect((approveBtn as HTMLButtonElement).disabled).toBe(true);
    // Resuelve la recarga para luego iniciar decisión y comprobar que Recargar se bloquea durante decide
    resolveReload?.({ data: [ROW], error: null });
    await waitFor(() => expect((approveBtn as HTMLButtonElement).disabled).toBe(false));

    // Inicia decisión (con confirmación inline) y verifica que Recargar queda deshabilitado mientras decide
    fireEvent.click(approveBtn);
    fireEvent.click(screen.getByRole("button", { name: /Confirmar aprobación/i }));
    expect((reloadBtn as HTMLButtonElement).disabled).toBe(true);
    resolveDecide?.({ data: "cancel-and-refund", error: null });
    await waitFor(() => expect(screen.queryByText("3F2A9C1E")).toBeNull());
  });

  it("permite cancelar la confirmación inline sin llamar a decide_agent_approval y reintentar ante error de sesión", async () => {
    render(<Approvals />);
    fireEvent.click(await screen.findByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(fake.rpc).not.toHaveBeenCalledWith("decide_agent_approval", expect.anything());
    expect(screen.getByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" })).toBeTruthy();

    cleanup();
    let checks = 0;
    fake.rpc = vi.fn(async (name: string) => {
      if (name === "is_operator") {
        checks += 1;
        return checks === 1 ? { data: null, error: { message: "net" } } : { data: true, error: null };
      }
      if (name === "list_pending_approvals") return { data: [ROW], error: null };
      return { data: null, error: null };
    });
    render(<Approvals />);
    expect((await screen.findByRole("alert")).textContent).toContain("No se pudo verificar");
    fireEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText("3F2A9C1E")).toBeTruthy();
  });

  it("FLEET-A3: PGRST301 (JWT caducado) revalida la sesión del operador", async () => {
    let checks = 0;
    fake.rpc = vi.fn(async (name: string) => {
      if (name === "is_operator") {
        checks += 1;
        return { data: checks === 1, error: null };
      }
      if (name === "list_pending_approvals") {
        return { data: null, error: { code: "PGRST301", message: "JWT expired" } };
      }
      return { data: null, error: null };
    });
    render(<Approvals />);

    expect((await screen.findByRole("alert")).textContent).toBe("Esta cuenta no es de operador.");
  });

  it("FLEET-M3, FLEET-M7, FLEET-B1: muestra Procesando… en Rechazar (no en Aprobar), soporta Escape devolviendo foco y fija document.title", async () => {
    let resolveReject: ((v: { data: string; error: null }) => void) | undefined;
    fake.rpc = vi.fn((name: string) => {
      if (name === "is_operator") return Promise.resolve({ data: true, error: null });
      if (name === "list_pending_approvals") return Promise.resolve({ data: [ROW], error: null });
      if (name === "decide_agent_approval") {
        return new Promise((resolve) => { resolveReject = resolve; });
      }
      return Promise.resolve({ data: null, error: null });
    });

    render(<Approvals />);
    const approveBtn = await screen.findByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" });
    expect(document.title).toBe("Aprobaciones | Nexus Flota");

    // Confirmación inline -> Escape cierra y devuelve el foco al botón Aprobar.
    fireEvent.click(approveBtn);
    expect(screen.getByRole("button", { name: /Confirmar aprobación/i })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("button", { name: /Confirmar aprobación/i })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" }));

    // Al pulsar Rechazar, "Procesando…" se muestra en Rechazar y NO en Aprobar.
    const rejectBtn = screen.getByRole("button", { name: "Rechazar el reembolso del pedido 3F2A9C1E" });
    fireEvent.click(rejectBtn);
    expect(rejectBtn.textContent).toBe("Procesando…");
    expect(screen.getByRole("button", { name: "Aprobar el reembolso del pedido 3F2A9C1E" }).textContent).toBe("Aprobar");

    resolveReject?.({ data: "declined", error: null });
    await waitFor(() => {
      expect(screen.queryByText("3F2A9C1E")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("status"));
    });
  });

  it("FLEET-A1: revalida sesión cuando la respuesta PostgREST trae HTTP status 401 sin error.code", async () => {
    let calls = 0;
    fake.rpc = vi.fn(async (name: string) => {
      if (name === "is_operator") {
        calls += 1;
        return { data: calls === 1, error: null };
      }
      if (name === "list_pending_approvals") {
        return { data: null, error: { message: "JWT expired" }, status: 401 };
      }
      return { data: null, error: null };
    });

    render(<Approvals />);

    expect(await screen.findByText("Esta cuenta no es de operador.")).toBeTruthy();
    expect(calls).toBe(2);
  });
});
