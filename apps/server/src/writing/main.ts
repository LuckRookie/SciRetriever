import { installServerFileLog } from "../logging/file-sink.js";
import { createLogger } from "../logging/index.js";
import { createWritingCompiler } from "./compile/index.js";
import { startWritingServer } from "./server.js";

/**
 * The writing process, a child of the portal. It is told `start` with the
 * service's home and its socket, answers `ready`, and goes on `stop`, on a
 * signal, or when the portal is gone.
 */
const log = createLogger("writing.process");

let running: ReturnType<typeof startWritingServer> | undefined;
let fileLog: ReturnType<typeof installServerFileLog> | undefined;
let closing = false;

async function close(code: number): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    await (await running)?.close();
    process.exitCode = code;
  } catch {
    process.exitCode = 1;
  } finally {
    fileLog?.close();
    if (process.connected) process.disconnect();
  }
}

process.on("message", (message: unknown) => {
  const value = message as Record<string, unknown> | null;
  if (value?.command === "stop") void close(0);
  else if (
    value?.command === "start" &&
    !running &&
    typeof value.home === "string" &&
    typeof value.socket_path === "string"
  ) {
    fileLog = installServerFileLog(value.home, { role: "writing" });
    running = startWritingServer({
      home: value.home,
      socketPath: value.socket_path,
      compiler: createWritingCompiler(),
    });
    running.then(
      () => process.send?.({ event: "ready", pid: process.pid }),
      (error: unknown) => {
        log.error(`writing-not-started: ${String(error)}`, {
          code: (error as { code?: string }).code ?? "unknown",
        });
        void close(1);
      },
    );
  }
});
process.once("disconnect", () => void close(0));
process.on("uncaughtExceptionMonitor", (error) =>
  log.error("writing-crashed", {
    code: (error as { code?: string }).code ?? error.name,
  }),
);
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => void close(0));
