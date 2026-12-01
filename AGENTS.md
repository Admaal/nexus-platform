# Nexus Platform

Tienda e-commerce y panel de flota en tiempo real enlazados por el ID del pedido, sobre Supabase. Proyecto de portfolio que evoluciona a un flujo **event-driven** (cola, idempotencia, reintentos, DLQ).

Este archivo es la fuente de verdad de la fase y de la valla. El historial vive en `docs/fases.md` y las decisiones en `docs/adr`.

## Fase actual

**Fase 5 — documentación.** README para personas con diagramas, ADRs en `docs/adr` y guía de despliegue. Plan de F0–F5 completado.

Cualquier trabajo nuevo empieza con un plan y un test en rojo.

## Stack

- Lenguaje: TypeScript estricto (`tsconfig.base.json`) en `apps/*`, `packages/domain` y Edge Functions (los tipos de Deno son shims hasta F2).
- Frontend: React 19 + Vite (`apps/store`, `apps/fleet`). Backend: Supabase (Postgres, Edge Functions en Deno, Realtime).
- Tests: Vitest + Testing Library (`npm test`), pgTAP (`npm run test:db`), E2E Playwright (`npm run test:e2e`, requiere Supabase local y `functions serve`). Mutation: Stryker.
- Dominio: `packages/domain/src/` (puro, sin framework ni E/S).
- Diseño: tokens y base de accesibilidad en `packages/ui` (`tokens.css`, `base.css`); los colores de estado cumplen AA.
- Lint de pureza: `no-restricted-imports` y `no-restricted-globals` en `packages/domain/eslint.config.js`.

## Principios no negociables

- El dominio no importa React, Supabase, pdf-lib, Node ni E/S. Comprobación: `npm run lint -w @nexus/domain`.
- El precio de un pedido lo decide el servidor con el catálogo, nunca el cliente. Comprobación: pgTAP de `place_order` (`supabase/tests/database/f1_security.test.sql`), en CI.
- Sin `any` implícito ni índices sin comprobar. Comprobación: `npm run typecheck` (`strict`, `noUncheckedIndexedAccess`).
- La UI cumple WCAG 2.1 AA. Comprobación: `e2e/a11y.spec.ts` (axe) y la auditoría dentro de `e2e/purchase.spec.ts`.

## Valla

1. **Pureza de dominio:** falla en el lint, no en la review. `fast`, `full` y `ci` corren `npm run lint` (todos los workspaces).
2. **TDD:** un test en rojo antes de implementar. `gates.ps1 fast` anota `RED` en `.cursor/red.log`.
3. **Mutation testing** solo del dominio, umbral 75 % (`break`). `full` corre la incremental si el diff toca `packages/domain/src/`; `ci` corre la completa.
4. **Hooks** (`.cursor/hooks.json`, PowerShell): `postToolUse` → `gates.ps1 fast`; `stop` → `gates.ps1 full`; `beforeShellExecution` → `guard-shell.ps1`.
   - Medición `full` en caliente: ~20 s (2026-11-15, domain + 2 apps, sin mutación pesada). El presupuesto del bucle rápido se fija tras medir `fast` varias veces; pendiente.
5. **CI** (`.github/workflows/ci.yml`): el job `gates` prueba el motor con `scripts/gates.tests.ps1` y luego llama a `scripts/gates.ps1 ci`; el job `gates-windows` corre todos los `scripts/gates*.tests.ps1` en Windows PowerShell, el shell de los hooks; job agregador `Gate obligatorio`.
6. **Rama `main`:** protegida por el ruleset `main protegida` de GitHub (repo público): exige el check `Gate obligatorio` (el job agregador de `ci.yml`; si lo renombras, actualiza también el ruleset) y prohíbe force push y borrado. Sin excepciones para administradores: todo llega por PR con CI en verde (`gh pr checks`).

## Cómo trabajo con IA

Uso agentes de IA con guardarraíles mecánicos, no confianza: TDD con test rojo real, mutation testing del dominio, gates en hooks y CI. Los hooks viven en `.cursor/`; el kit está versionado para que cualquiera pueda reproducir el flujo.

## Comandos

- Rápido: `powershell -NoProfile -File scripts/gates.ps1 fast <ruta>`
- Completo local: `powershell -NoProfile -File scripts/gates.ps1 full`
- CI: `powershell -NoProfile -File scripts/gates.ps1 ci`
- Tests de la valla: `powershell -NoProfile -File scripts/run-gate-tests.ps1`
- Config del proyecto: `scripts/gates.config.ps1`
- Recuperar un checkpoint de `guard-shell`: `git restore --source=<ref de refs/valla/checkpoints> -- .`
