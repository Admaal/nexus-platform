# 0016. Un operador aprueba los reembolsos grandes del asistente

Estado: aceptada

## Contexto

El asistente propone y la persona confirma ([ADR 0013](0013-el-modelo-nunca-toca-el-dinero.md)). Una inyección, en el peor caso, propone cancelar un pedido propio de quien la escribe. Aun así, un reembolso alto sale de la tienda con un solo clic dentro de un chat con un modelo de por medio. Para los importes altos queremos que lo revise una persona de la tienda.

Hasta ahora no existía la figura de operador: el panel de flota es público y no tiene inicio de sesión.

## Decisión

- **Umbral: más de 200 €.**
  - La regla vive en el dominio (`needsOperatorApproval`, `AGENT_LIMITS.approvalThresholdMinor = 20000`), y la BD la repite, como hace con la confirmación.
  - Solo afecta a las propuestas del asistente. El botón «Cancelar pedido» sigue directo, porque es una acción humana sin modelo de por medio.
- **Un estado más.**
  - Al confirmar una propuesta de más de 200 €, pasa a `awaiting_approval` y no toca ni el pedido ni el pago.
  - La propuesta en espera sigue abierta: no se crea otra para el mismo pedido.
  - La persona ya no puede retirarla.
  - `propose_order_cancellation` devuelve `needs_approval`, para que el asistente avise antes de confirmar.
- **Operador: `app_metadata.role = 'operator'`.**
  - Solo puede asignarlo `service_role`, así que nadie se lo pone a sí mismo.
  - `is_operator()` lo lee de `auth.users`, no del token: retirar el rol tiene efecto en la siguiente llamada.
- **Dos RPC, solo para operadores.**
  - `list_pending_approvals()` devuelve la referencia, el importe, el estado del pedido y desde cuándo espera. No devuelve el correo, el nombre ni el id de la persona.
  - `decide_agent_approval(id, approve)`:
    - al aprobar, ejecuta la misma cancelación que el botón;
    - al rechazar, deja `declined` sin tocar el pedido;
    - guarda quién decidió (`decided_by`);
    - es idempotente.
- **La cancelación, en un solo sitio.** `cancel_order_internal(order_id)` contiene la lógica que antes estaba en `request_order_cancellation`. Nadie puede ejecutarla directamente: la llaman `request_order_cancellation` (comprueba el dueño) y `decide_agent_approval` (comprueba el operador).
- **Dónde decide el operador:** en `/aprobaciones` del panel de flota, con correo y contraseña. El mapa sigue siendo público.

## Consecuencias

- Un reembolso de más de 200 € pedido por el asistente necesita dos personas: quien compró y un operador.
- Si el pedido se entrega mientras espera, aprobar devuelve `too-late` y no reembolsa.
- La espera no caduca ni avisa por correo: la persona ve el resultado en su pedido. Son posibles mejoras.
- La cuenta de operador se crea a mano: en el panel de Supabase, y luego se le da el rol con SQL ([DEPLOY](../DEPLOY.md)).
