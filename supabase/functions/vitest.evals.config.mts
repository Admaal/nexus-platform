// Solo las evals contra el modelo real (`npm run evals:agent`); el `npm test` normal no las ve.
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["**/*.eval.ts"], testTimeout: 15 * 60_000 },
});
