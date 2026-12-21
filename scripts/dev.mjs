/** Arranca tienda y fleet en paralelo en desarrollo local sin depender de npx concurrently. */
import { spawn } from "node:child_process";

const children = [
  spawn("npm", ["run", "dev:store"], { stdio: "inherit", shell: process.platform === "win32" }),
  spawn("npm", ["run", "dev:fleet"], { stdio: "inherit", shell: process.platform === "win32" }),
];

const shutdown = (signal) => {
  for (const child of children) child.kill(signal);
  process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

for (const child of children) {
  child.on("exit", (code) => {
    if (code && code !== 0) {
      for (const other of children) other.kill("SIGTERM");
      process.exit(code);
    }
  });
}
