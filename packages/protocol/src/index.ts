import { z } from "zod";

export const PROTOCOL_VERSION = 1 as const;

/** Transport-level limits and cadence defaults. */
export const LIMITS = {
  /** WebSocket frame limit and JSON message limit. */
  maxMessageBytes: 1024 * 1024,
  heartbeatIntervalMs: 25_000,
  missedHeartbeatThreshold: 3,
  pairingCodeTtlMs: 5 * 60 * 1000,
  maxPromptChars: 100_000,
  defaultRequestTimeoutMs: 30_000,
  maxPendingRequestsPerDevice: 64,
} as const;

export const idSchema = z.string().uuid();
export const timestampSchema = z.string().datetime({ offset: true });
export const platformSchema = z.enum(["macos", "windows"]);

export const deviceStateSchema = z.enum([
  "creating",
  "waiting_for_agent",
  "running",
  "idle",
  "stopping",
  "stopped",
  "failed",
]);

const relativePathSchema = z.string().min(1).max(4096);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const patchEditSchema = z
  .object({
    oldText: z
      .string()
      .min(1)
      .max(512 * 1024),
    newText: z.string().max(512 * 1024),
    replaceAll: z.boolean().optional(),
  })
  .strict();

export const operationErrorSchema = z
  .object({
    code: z.string().min(1).max(80),
    message: z.string().min(1).max(2000),
    details: z.record(z.unknown()).optional(),
  })
  .strict();

/** Workspace operations handled by the local agent. */
export const operationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("workspace.list") }).strict(),
  z.object({ op: z.literal("workspace.info"), workspaceId: idSchema }).strict(),
  z
    .object({
      op: z.literal("workspace.listFiles"),
      workspaceId: idSchema,
      path: relativePathSchema.optional(),
      maxDepth: z.number().int().min(1).max(8).optional(),
      maxResults: z.number().int().min(1).max(2000).optional(),
    })
    .strict(),
  z
    .object({ op: z.literal("file.read"), workspaceId: idSchema, path: relativePathSchema })
    .strict(),
  z
    .object({
      op: z.literal("file.search"),
      workspaceId: idSchema,
      query: z.string().min(1).max(500),
      regex: z.boolean().optional(),
      include: z.string().max(256).optional(),
      exclude: z.string().max(256).optional(),
      maxResults: z.number().int().min(1).max(500).optional(),
    })
    .strict(),
  z.object({ op: z.literal("git.status"), workspaceId: idSchema }).strict(),
  z
    .object({
      op: z.literal("git.diff"),
      workspaceId: idSchema,
      path: relativePathSchema.optional(),
      staged: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("file.proposePatch"),
      workspaceId: idSchema,
      path: relativePathSchema,
      expectedHash: hashSchema,
      edits: z.array(patchEditSchema).min(1).max(200),
    })
    .strict(),
  z
    .object({
      op: z.literal("file.applyPatch"),
      workspaceId: idSchema,
      proposalId: idSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal("task.run"),
      workspaceId: idSchema,
      taskId: z.string().min(1).max(100),
      args: z.array(z.string().max(1000)).max(32).optional(),
    })
    .strict(),
]);

export type Operation = z.infer<typeof operationSchema>;

export const sessionStateSchema = deviceStateSchema;

export const sessionSchema = z
  .object({
    id: idSchema,
    deviceId: idSchema,
    workspaceId: idSchema,
    title: z.string().max(200),
    state: sessionStateSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    processId: z.number().int().nullable(),
    logPath: z.string(),
    lastError: z.string().nullable(),
  })
  .strict();

/** Loosely-typed streamed session events; `type` is normalised by the server. */
export const sessionEventSchema = z
  .object({
    type: z.string().min(1).max(80),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Payload schemas
// ---------------------------------------------------------------------------

const clientPayloads = {
  "device.hello": z
    .object({
      deviceId: idSchema,
      platform: platformSchema,
      agentVersion: z.string().max(40),
      hostname: z.string().max(100).optional(),
    })
    .strict(),
  "device.heartbeat": z
    .object({
      activeOperations: z.number().int().min(0).max(1000).optional(),
    })
    .strict(),
  "workspace.register": z
    .object({
      workspaceId: idSchema,
      displayName: z.string().min(1).max(120),
      canonicalLocalPath: z.string().max(4096),
    })
    .strict(),
  "workspace.unregister": z.object({ workspaceId: idSchema }).strict(),
  "agent.response": z
    .object({
      ok: z.boolean(),
      result: z.unknown().optional(),
      error: operationErrorSchema.optional(),
    })
    .strict(),
  "agent.operationProgress": z
    .object({
      requestId: idSchema,
      phase: z.string().min(1).max(60),
      message: z.string().max(500).optional(),
    })
    .strict(),
  "agent.error": z
    .object({
      code: z.string().min(1).max(80),
      message: z.string().min(1).max(2000),
      requestId: idSchema.optional(),
    })
    .strict(),
  "session.create": z
    .object({
      workspaceId: idSchema,
      title: z.string().max(200).optional(),
    })
    .strict(),
  "session.list": z.object({}).strict(),
  "session.resume": z.object({ sessionId: idSchema }).strict(),
  "session.stop": z.object({ sessionId: idSchema }).strict(),
  "session.prompt": z
    .object({
      sessionId: idSchema,
      text: z.string().min(1).max(LIMITS.maxPromptChars),
    })
    .strict(),
  "session.history": z
    .object({
      sessionId: idSchema,
      limit: z.number().int().min(1).max(1000).optional(),
    })
    .strict(),
  "session.logs": z
    .object({
      sessionId: idSchema,
      maxBytes: z
        .number()
        .int()
        .min(1)
        .max(512 * 1024)
        .optional(),
    })
    .strict(),
} as const;

const serverPayloads = {
  "server.welcome": z
    .object({
      deviceId: idSchema,
      serverTime: timestampSchema,
      heartbeatIntervalMs: z.number().int().positive(),
      missedHeartbeatThreshold: z.number().int().positive(),
      protocolVersion: z.literal(PROTOCOL_VERSION),
      deviceName: z.string().max(120),
    })
    .strict(),
  "workspace.registered": z
    .object({
      workspaceId: idSchema,
      enabled: z.boolean(),
    })
    .strict(),
  "agent.request": z.object({ operation: operationSchema }).strict(),
  "agent.cancel": z
    .object({
      requestId: idSchema,
      reason: z.string().max(300).optional(),
    })
    .strict(),
  "session.status": z.object({ session: sessionSchema }).strict(),
  "session.event": z
    .object({
      sessionId: idSchema,
      seq: z.number().int().min(0),
      event: sessionEventSchema,
    })
    .strict(),
  "control.response": z
    .object({
      ok: z.boolean(),
      result: z.unknown().optional(),
      error: operationErrorSchema.optional(),
    })
    .strict(),
  "device.revoked": z
    .object({
      reason: z.string().max(300),
    })
    .strict(),
  "server.error": z
    .object({
      code: z.string().min(1).max(80),
      message: z.string().min(1).max(2000),
      requestId: idSchema.optional(),
    })
    .strict(),
} as const;

export type ClientMessageType = keyof typeof clientPayloads;
export type ServerMessageType = keyof typeof serverPayloads;

/** Types that must carry a correlationId (request/response or routing). */
export const CORRELATED_CLIENT_TYPES: ReadonlySet<string> = new Set([
  "agent.response",
  "agent.operationProgress",
  "session.create",
  "session.list",
  "session.resume",
  "session.stop",
  "session.prompt",
  "session.history",
  "session.logs",
]);

export const CORRELATED_SERVER_TYPES: ReadonlySet<string> = new Set([
  "agent.request",
  "agent.cancel",
  "control.response",
]);

const envelopeBase = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  messageId: idSchema,
  correlationId: idSchema.optional(),
  sentAt: timestampSchema,
};

function buildEnvelope<Type extends string>(type: Type, payload: z.ZodTypeAny) {
  return z.object({ ...envelopeBase, type: z.literal(type), payload }).strict();
}

export const clientMessageSchema = z.discriminatedUnion("type", [
  buildEnvelope("device.hello", clientPayloads["device.hello"]),
  buildEnvelope("device.heartbeat", clientPayloads["device.heartbeat"]),
  buildEnvelope("workspace.register", clientPayloads["workspace.register"]),
  buildEnvelope("workspace.unregister", clientPayloads["workspace.unregister"]),
  buildEnvelope("agent.response", clientPayloads["agent.response"]),
  buildEnvelope("agent.operationProgress", clientPayloads["agent.operationProgress"]),
  buildEnvelope("agent.error", clientPayloads["agent.error"]),
  buildEnvelope("session.create", clientPayloads["session.create"]),
  buildEnvelope("session.list", clientPayloads["session.list"]),
  buildEnvelope("session.resume", clientPayloads["session.resume"]),
  buildEnvelope("session.stop", clientPayloads["session.stop"]),
  buildEnvelope("session.prompt", clientPayloads["session.prompt"]),
  buildEnvelope("session.history", clientPayloads["session.history"]),
  buildEnvelope("session.logs", clientPayloads["session.logs"]),
]);

export const serverMessageSchema = z.discriminatedUnion("type", [
  buildEnvelope("server.welcome", serverPayloads["server.welcome"]),
  buildEnvelope("workspace.registered", serverPayloads["workspace.registered"]),
  buildEnvelope("agent.request", serverPayloads["agent.request"]),
  buildEnvelope("agent.cancel", serverPayloads["agent.cancel"]),
  buildEnvelope("session.status", serverPayloads["session.status"]),
  buildEnvelope("session.event", serverPayloads["session.event"]),
  buildEnvelope("control.response", serverPayloads["control.response"]),
  buildEnvelope("device.revoked", serverPayloads["device.revoked"]),
  buildEnvelope("server.error", serverPayloads["server.error"]),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type ClientMessageOf<T extends ClientMessageType> = Extract<ClientMessage, { type: T }>;
export type ServerMessageOf<T extends ServerMessageType> = Extract<ServerMessage, { type: T }>;

export type Envelope<T = unknown, Type extends string = string> = {
  protocolVersion: typeof PROTOCOL_VERSION;
  messageId: string;
  correlationId?: string;
  type: Type;
  sentAt: string;
  payload: T;
};

export type ValidationResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: { code: "INVALID_MESSAGE" | "TOO_LARGE"; message: string; issues?: unknown };
    };

function parseWithLimit<T>(
  schema: z.ZodType<T>,
  raw: string | Buffer | Uint8Array,
  maxBytes: number,
): ValidationResult<T> {
  const bytes = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.byteLength;
  if (bytes > maxBytes) {
    return {
      ok: false,
      error: { code: "TOO_LARGE", message: `Message exceeds ${maxBytes} bytes` },
    };
  }
  let data: unknown;
  try {
    const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: "INVALID_MESSAGE", message: "Malformed JSON" } };
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: "INVALID_MESSAGE",
        message: "Schema validation failed",
        issues: parsed.error.issues,
      },
    };
  }
  return { ok: true, value: parsed.data };
}

export function parseClientMessage(
  raw: string | Buffer | Uint8Array,
  maxBytes: number = LIMITS.maxMessageBytes,
): ValidationResult<ClientMessage> {
  return parseWithLimit(clientMessageSchema, raw, maxBytes);
}

export function parseServerMessage(
  raw: string | Buffer | Uint8Array,
  maxBytes: number = LIMITS.maxMessageBytes,
): ValidationResult<ServerMessage> {
  return parseWithLimit(serverMessageSchema, raw, maxBytes);
}

/** Validate correlation rules in addition to schema validation. */
export function validateCorrelation(msg: ClientMessage | ServerMessage): string | null {
  if (CORRELATED_CLIENT_TYPES.has(msg.type) || CORRELATED_SERVER_TYPES.has(msg.type)) {
    if (!msg.correlationId) return `${msg.type} requires correlationId`;
  }
  return null;
}

export function makeEnvelope<T extends string, P>(
  type: T,
  payload: P,
  opts: { correlationId?: string; messageId?: string; sentAt?: string } = {},
): Envelope<P, T> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    messageId: opts.messageId ?? crypto.randomUUID(),
    ...(opts.correlationId ? { correlationId: opts.correlationId } : {}),
    type,
    sentAt: opts.sentAt ?? new Date().toISOString(),
    payload,
  };
}

// ---------------------------------------------------------------------------
// HTTP pairing / admin API schemas
// ---------------------------------------------------------------------------

export const pairingRequestSchema = z
  .object({
    code: z.string().min(4).max(64),
    displayName: z.string().min(1).max(80),
    platform: platformSchema,
    agentVersion: z.string().max(40),
  })
  .strict();

export const pairingResponseSchema = z
  .object({
    deviceId: idSchema,
    credential: z.string().min(20),
    serverTime: timestampSchema,
  })
  .strict();

// ---------------------------------------------------------------------------
// Account / device-login API schemas
// ---------------------------------------------------------------------------

/** Usernames are stored lower-case: 3–32 chars of a–z, 0–9, dot, underscore, hyphen. */
export const accountUsernameSchema = z
  .string()
  .trim()
  .min(3)
  .max(32)
  .transform((value) => value.toLowerCase())
  .pipe(z.string().regex(/^[a-z0-9][a-z0-9._-]{2,31}$/));

export const accountPasswordSchema = z.string().min(10).max(200);

export const accountRoleSchema = z.enum(["admin", "user"]);

export const accountPublicSchema = z
  .object({
    id: idSchema,
    username: accountUsernameSchema,
    displayName: z.string().min(1).max(80),
    role: accountRoleSchema,
  })
  .strict();

export const accountLoginRequestSchema = z
  .object({
    username: z.string().min(1).max(64),
    password: z.string().min(1).max(200),
    displayName: z.string().min(1).max(80),
    platform: platformSchema,
    agentVersion: z.string().max(40).optional(),
  })
  .strict();

export const accountLoginResponseSchema = z
  .object({
    deviceId: idSchema,
    credential: z.string().min(20),
    serverTime: timestampSchema,
    account: accountPublicSchema,
  })
  .strict();

export type AccountLoginRequest = z.infer<typeof accountLoginRequestSchema>;
export type AccountLoginResponse = z.infer<typeof accountLoginResponseSchema>;

export const ipcToolRequestSchema = z
  .object({
    tool: z.enum([
      "workspace_info",
      "workspace_list_files",
      "file_read",
      "file_search",
      "git_status",
      "git_diff",
      "file_propose_patch",
      "file_apply_patch",
      "task_run_approved",
    ]),
    arguments: z.record(z.unknown()).default({}),
  })
  .strict();

export type IpcToolRequest = z.infer<typeof ipcToolRequestSchema>;

/** MCP tool arguments (sessionId/deviceId/workspaceId are never authoritative from the model). */
export const toolArgsSchemas = {
  workspace_info: z.object({}).strict(),
  workspace_list_files: z
    .object({
      path: relativePathSchema.optional(),
      maxDepth: z.number().int().min(1).max(8).optional(),
      maxResults: z.number().int().min(1).max(2000).optional(),
    })
    .strict(),
  file_read: z.object({ path: relativePathSchema }).strict(),
  file_search: z
    .object({
      query: z.string().min(1).max(500),
      regex: z.boolean().optional(),
      include: z.string().max(256).optional(),
      exclude: z.string().max(256).optional(),
      maxResults: z.number().int().min(1).max(500).optional(),
    })
    .strict(),
  git_status: z.object({}).strict(),
  git_diff: z
    .object({
      path: relativePathSchema.optional(),
      staged: z.boolean().optional(),
    })
    .strict(),
  file_propose_patch: z
    .object({
      path: relativePathSchema,
      expectedHash: hashSchema,
      edits: z.array(patchEditSchema).min(1).max(200),
    })
    .strict(),
  file_apply_patch: z.object({ proposalId: idSchema }).strict(),
  task_run_approved: z
    .object({
      taskId: z.string().min(1).max(100),
      args: z.array(z.string().max(1000)).max(32).optional(),
    })
    .strict(),
} as const;

export type ToolName = keyof typeof toolArgsSchemas;
