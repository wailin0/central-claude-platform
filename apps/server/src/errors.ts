import type { OperationError } from "@ccp/shared-types";

export class GatewayError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly httpStatus = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "GatewayError";
  }

  toOperationError(): OperationError {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function toOperationError(err: unknown, fallbackCode = "INTERNAL_ERROR"): OperationError {
  if (err instanceof GatewayError) return err.toOperationError();
  if (err && typeof err === "object" && "code" in err && "message" in err) {
    const e = err as { code: unknown; message: unknown; details?: Record<string, unknown> };
    if (typeof e.code === "string" && typeof e.message === "string") {
      return { code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) };
    }
  }
  const message = err instanceof Error ? err.message : "Unexpected error";
  return { code: fallbackCode, message };
}
