/**
 * Observability and redacting logger for web-agent
 */

const SENSITIVE_PATTERNS = [
  /(?:sk-ant-|bearer\s+|secret[_-]|token[_-]|auth[_-]|key[_-])([a-zA-Z0-9_\-\.]{8,})/gi,
  /("?(?:secret|token|password|auth|authorization|apiKey)"?\s*[:=]\s*"?)([^"\s,}{]+)/gi,
];

export function redactSensitiveTokens(input: string): string {
  let redacted = input;
  for (const pattern of SENSITIVE_PATTERNS) {
    redacted = redacted.replace(pattern, (match, p1, p2) => {
      if (p2 !== undefined) {
        return `${p1}[REDACTED]`;
      }
      return `${match.slice(0, 7)}...[REDACTED]`;
    });
  }
  return redacted;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  message: string;
  context?: Record<string, unknown>;
}

export class Logger {
  constructor(private readonly prefix: string) {}

  private format(level: LogLevel, message: string, context?: Record<string, unknown>): string {
    const time = new Date().toISOString();
    const cleanMsg = redactSensitiveTokens(message);
    const ctx = context ? ` ${redactSensitiveTokens(JSON.stringify(context))}` : "";
    return `[${time}] [${level.toUpperCase()}] [${this.prefix}] ${cleanMsg}${ctx}`;
  }

  debug(message: string, context?: Record<string, unknown>) {
    if (process.env.NODE_ENV !== "production") {
      console.debug(this.format("debug", message, context));
    }
  }

  info(message: string, context?: Record<string, unknown>) {
    console.info(this.format("info", message, context));
  }

  warn(message: string, context?: Record<string, unknown>) {
    console.warn(this.format("warn", message, context));
  }

  error(message: string, error?: unknown, context?: Record<string, unknown>) {
    const errorDetails = error instanceof Error ? { errorName: error.name, errorMessage: error.message, stack: error.stack } : { rawError: String(error) };
    console.error(this.format("error", message, { ...context, ...errorDetails }));
  }
}

export function createLogger(prefix: string): Logger {
  return new Logger(prefix);
}
