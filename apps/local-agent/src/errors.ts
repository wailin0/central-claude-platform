import type { OperationError } from "@ccp/shared-types";
import { PathSecurityError } from "@ccp/validation";

export class AgentError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AgentError";
  }
}

export function toOperationError(err: unknown): OperationError {
  if (err instanceof PathSecurityError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof AgentError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    };
  }
  if (err && typeof err === "object" && (err as { name?: string }).name === "AbortError") {
    return { code: "CANCELLED", message: "Operation was cancelled" };
  }
  if (err instanceof Error) {
    return { code: "INTERNAL_ERROR", message: err.message };
  }
  return { code: "INTERNAL_ERROR", message: "Unexpected local agent error" };
}
