/** Arranca tienda y fleet en paralelo en desarrollo local sin depender de npx concurrently. */
import { spawn, spawnSync } from "node:child_process";

const children = [
  spawn("npm", ["run", "dev:store"], { stdio: "inherit", shell: process.platform === "win32" }),
  spawn("npm", ["run", "dev:fleet"], { stdio: "inherit", shell: process.platform === "win32" }),
];

let shuttingDown = false;

function killTree(child, signal) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill(signal);
  }
}

const shutdown = (signal, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) killTree(child, signal);
  process.exit(exitCode);
};

process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGTERM", () => shutdown("SIGTERM", 0));

for (const child of children) {
  child.on("exit", (code) => {
    if (!shuttingDown && code && code !== 0) {
      shutdown("SIGTERM", code);
    }
  });
}
