import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { addLogSink } from "./index.js";

const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_LOG_FILES = 5;

type ServerLogRole = "supervisor" | "library" | "writing";

interface ServerFileLogOptions {
  readonly role?: ServerLogRole;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
}

interface ServerFileLogHandle {
  readonly path: string;
  close(): void;
}

export function serverLogFilePath(
  home: string,
  role: ServerLogRole = "supervisor",
): string {
  const filename = role === "supervisor" ? "server.log" : `${role}.log`;
  return join(resolve(home), ".sciretriever", "logs", filename);
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore permission adjustment failures on non-POSIX mounts.
    }
  }
}

function ignoreMissing(action: () => void): void {
  try {
    action();
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
}

function rotateLogFiles(logPath: string, maxFiles: number): void {
  if (maxFiles <= 1) {
    ignoreMissing(() => unlinkSync(logPath));
    return;
  }
  ignoreMissing(() => unlinkSync(`${logPath}.${maxFiles - 1}`));
  for (let i = maxFiles - 2; i >= 1; i -= 1) {
    ignoreMissing(() => renameSync(`${logPath}.${i}`, `${logPath}.${i + 1}`));
  }
  ignoreMissing(() => renameSync(logPath, `${logPath}.1`));
}

function openPrivateLog(
  logPath: string,
  logDir: string,
): {
  readonly fd: number;
  readonly size: number;
} {
  ensurePrivateDir(logDir);
  const fd = openSync(
    logPath,
    constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY,
    0o600,
  );
  if (process.platform !== "win32") {
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
  }
  return { fd, size: fstatSync(fd).size };
}

function tagProcessRole(stampedLine: string, role: ServerLogRole): string {
  const sep = stampedLine.indexOf(" ");
  if (sep < 0) return `process=${role} ${stampedLine}`;
  return `${stampedLine.slice(0, sep)} process=${role}${stampedLine.slice(sep)}`;
}

/**
 * Installs a rotating 0600 server log file sink alongside stderr.
 * Each process writes to its own file (`server.log` for supervisor, `library.log`
 * for library workers, `writing.log` for the writing process) through a single
 * persistent fd with in-memory size tracking.
 */
export function installServerFileLog(
  home: string,
  options: ServerFileLogOptions = {},
): ServerFileLogHandle {
  const role: ServerLogRole = options.role ?? "supervisor";
  const maxBytes = Math.max(256, options.maxBytes ?? DEFAULT_MAX_LOG_BYTES);
  const maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_LOG_FILES);
  const logPath = serverLogFilePath(home, role);
  const logDir = dirname(logPath);

  let fd: number | null = null;
  let currentSize = 0;
  const opened = openPrivateLog(logPath, logDir);
  fd = opened.fd;
  currentSize = opened.size;

  let closed = false;
  const closeFd = (): void => {
    if (fd !== null) {
      const target = fd;
      fd = null;
      closeSync(target);
    }
  };

  const writeLine = (line: string): void => {
    if (closed) return;
    const payload = Buffer.from(`${tagProcessRole(line, role)}\n`, "utf8");
    if (fd === null) {
      const next = openPrivateLog(logPath, logDir);
      fd = next.fd;
      currentSize = next.size;
    }
    if (currentSize > 0 && currentSize + payload.byteLength > maxBytes) {
      closeFd();
      ensurePrivateDir(logDir);
      rotateLogFiles(logPath, maxFiles);
      const next = openPrivateLog(logPath, logDir);
      fd = next.fd;
      currentSize = next.size;
    }
    writeSync(fd, payload);
    currentSize += payload.byteLength;
  };

  const detach = addLogSink(writeLine);
  return {
    path: logPath,
    close() {
      if (closed) return;
      closed = true;
      detach();
      closeFd();
    },
  };
}
