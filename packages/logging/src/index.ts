export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_KEY_RE =
  /(token|secret|password|passwd|credential|authorization|cookie|apikey|api_key|privatekey|private_key|oauth|bearer)/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-[A-Za-z0-9_-]{10,}\b/g,
  /\bccp_[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
];

const MAX_STRING = 2000;
const MAX_DEPTH = 8;
const MAX_KEYS = 100;

export const REDACTED = "[REDACTED]";

/** Recursively redact secrets from a value before logging. Never throws. */
export function redact(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    let out = value;
    for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, REDACTED);
    if (out.length > MAX_STRING) out = `${out.slice(0, MAX_STRING)}...[truncated]`;
    return out;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return "[unserialisable]";
  if (depth >= MAX_DEPTH) return "[max-depth]";
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redact(value.message, depth + 1, seen),
      stack: value.stack ? redact(value.stack, depth + 1, seen) : undefined,
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_KEYS).map((v) => redact(v, depth + 1, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (count++ >= MAX_KEYS) {
        out["__truncated__"] = true;
        break;
      }
      out[key] = SECRET_KEY_RE.test(key) ? REDACTED : redact(val, depth + 1, seen);
    }
    return out;
  }
  return String(value);
}

export type Logger = {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
};

export type LoggerOptions = {
  name: string;
  level?: LogLevel;
  /** Defaults to JSON lines on stdout; pass a custom sink for tests. */
  sink?: (line: string) => void;
  base?: Record<string, unknown>;
  clock?: () => Date;
};

export function createLogger(options: LoggerOptions): Logger {
  const minLevel = LEVEL_ORDER[options.level ?? "info"];
  const sink = options.sink ?? ((line: string) => process.stdout.write(line + "\n"));
  const clock = options.clock ?? (() => new Date());

  function emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_ORDER[level] < minLevel) return;
    const record: Record<string, unknown> = {
      ts: clock().toISOString(),
      level,
      logger: options.name,
      message,
      ...(options.base ? (redact(options.base) as Record<string, unknown>) : {}),
      ...(meta ? (redact(meta) as Record<string, unknown>) : {}),
    };
    try {
      sink(JSON.stringify(record));
    } catch {
      // Logging must never crash the process.
    }
  }

  return {
    debug: (m, meta) => emit("debug", m, meta),
    info: (m, meta) => emit("info", m, meta),
    warn: (m, meta) => emit("warn", m, meta),
    error: (m, meta) => emit("error", m, meta),
    child(fields) {
      return createLogger({ ...options, base: { ...options.base, ...fields }, sink });
    },
  };
}

export const silentLogger: Logger = (() => {
  const logger = createLogger({ name: "silent", level: "error", sink: () => {} });
  return logger;
})();
