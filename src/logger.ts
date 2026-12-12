/**
 * Hindsight OpenClaw plugin logger.
 *
 * Routes output through OpenClaw's api.logger for consistent formatting
 * with other plugins (same colors/timestamps as mem0, etc.).
 *
 * Features:
 *  - Configurable log level: 'off' | 'error' | 'warning' | 'info' | 'debug'
 */

type LogLevel = "off" | "error" | "warning" | "info" | "debug";

interface LoggerConfig {
  /** Minimum severity to print. Default: 'info' */
  logLevel?: LogLevel;
}

// Muted blue (38;5;103 = slate/dusty blue from 256-color palette)
const PREFIX = "\x1b[38;5;103mhindsight:\x1b[0m";

const LEVEL_RANK: Record<LogLevel, number> = {
  off: 0,
  error: 1,
  warning: 2,
  info: 3,
  debug: 4,
};

// Output backend — set via setApiLogger, falls back to console
let apiLogger: {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
} = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(msg),
  error: (msg) => console.error(msg),
};

let currentLevel: LogLevel = "info";

/** Bind to OpenClaw's api.logger for consistent output formatting */
export function setApiLogger(logger: {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}): void {
  apiLogger = logger;
}

export function configureLogger(cfg: LoggerConfig): void {
  currentLevel = cfg.logLevel ?? "info";
}

function allowed(level: LogLevel): boolean {
  return LEVEL_RANK[currentLevel] >= LEVEL_RANK[level];
}

/** Info-level log (requires 'info' or higher) */
export function info(msg: string): void {
  if (!allowed("info")) return;
  apiLogger.info(`${PREFIX} ${msg}`);
}

/** Debug log (requires 'debug') */
export function verbose(msg: string): void {
  if (!allowed("debug")) return;
  apiLogger.info(`${PREFIX} ${msg}`);
}

/** Warning (requires 'warning' or higher) */
export function warn(msg: string): void {
  if (!allowed("warning")) return;
  apiLogger.warn(`${PREFIX} ${msg}`);
}

/** Error (requires 'error' or higher) */
export function error(msg: string, err?: unknown): void {
  if (!allowed("error")) return;
  const detail = err instanceof Error ? err.message : err ? String(err) : "";
  apiLogger.error(`${PREFIX} ${detail ? `${msg}: ${detail}` : msg}`);
}
