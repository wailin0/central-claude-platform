import { describe, expect, it } from "vitest";
import {
  LIMITS,
  PROTOCOL_VERSION,
  makeEnvelope,
  parseClientMessage,
  parseServerMessage,
  toolArgsSchemas,
  validateCorrelation,
} from "../src/index.js";

const deviceId = "11111111-1111-4111-8111-111111111111";
const correlationId = "22222222-2222-4222-8222-222222222222";

function wire(type: string, payload: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    protocolVersion: PROTOCOL_VERSION,
    messageId: "33333333-3333-4333-8333-333333333333",
    type,
    payload,
    sentAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  });
}

describe("protocol message validation", () => {
  it("accepts well-formed client messages", () => {
    const hello = parseClientMessage(
      wire("device.hello", {
        deviceId,
        platform: "macos",
        agentVersion: "0.1.0",
        hostname: "mac",
      }),
    );
    expect(hello.ok).toBe(true);

    const prompt = parseClientMessage(
      wire("session.prompt", { sessionId: deviceId, text: "hello" }, { correlationId }),
    );
    expect(prompt.ok).toBe(true);
    if (prompt.ok && prompt.value.type === "session.prompt") {
      expect(prompt.value.payload.text).toBe("hello");
      expect(prompt.value.correlationId).toBe(correlationId);
    }
  });

  it("rejects unknown message types, extra fields, wrong versions, bad platforms and malformed JSON", () => {
    expect(parseClientMessage(wire("device.unknown", {})).ok).toBe(false);
    expect(
      parseClientMessage(wire("device.heartbeat", { activeOperations: 0, extra: true })).ok,
    ).toBe(false);
    expect(
      parseClientMessage(wire("device.hello", { deviceId, platform: "linux", agentVersion: "1" }))
        .ok,
    ).toBe(false);
    expect(
      parseClientMessage(wire("device.heartbeat", { activeOperations: 0 }, { protocolVersion: 2 }))
        .ok,
    ).toBe(false);
    expect(parseClientMessage("{not json").ok).toBe(false);
    expect(parseClientMessage("null").ok).toBe(false);
  });

  it("enforces the maximum message size before parsing", () => {
    const huge = wire("device.heartbeat", { activeOperations: 0 }) + " ".repeat(2048);
    const res = parseClientMessage(huge, 1024);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("TOO_LARGE");
  });

  it("requires correlation IDs for request/response messages", () => {
    const response = parseClientMessage(wire("agent.response", { ok: true, result: {} }));
    expect(response.ok).toBe(true);
    if (response.ok) expect(validateCorrelation(response.value)).toMatch(/correlationId/);

    const withId = parseClientMessage(
      wire("agent.response", { ok: true, result: {} }, { correlationId }),
    );
    expect(withId.ok).toBe(true);
    if (withId.ok) expect(validateCorrelation(withId.value)).toBeNull();

    const serverRequest = parseServerMessage(
      wire("agent.request", { operation: { op: "workspace.list" } }),
    );
    expect(serverRequest.ok).toBe(true);
    if (serverRequest.ok) expect(validateCorrelation(serverRequest.value)).toMatch(/correlationId/);

    const serverCancel = parseServerMessage(
      wire("agent.cancel", { requestId: deviceId }, { correlationId }),
    );
    expect(serverCancel.ok).toBe(true);
    if (serverCancel.ok) expect(validateCorrelation(serverCancel.value)).toBeNull();
  });

  it("builds envelopes with protocol defaults and optional correlation", () => {
    const env = makeEnvelope("device.heartbeat", { activeOperations: 1 });
    expect(env.protocolVersion).toBe(1);
    expect(env.messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(env.correlationId).toBeUndefined();
    expect(Number.isNaN(Date.parse(env.sentAt))).toBe(false);

    const withCorr = makeEnvelope("agent.cancel", { requestId: deviceId }, { correlationId });
    expect(withCorr.correlationId).toBe(correlationId);
  });

  it("validates operations and MCP tool arguments strictly", () => {
    const good = parseClientMessage(
      wire("session.create", { workspaceId: deviceId }, { correlationId }),
    );
    expect(good.ok).toBe(true);

    // MCP tool args must never accept workspaceId/sessionId/deviceId from the model.
    for (const schema of Object.values(toolArgsSchemas)) {
      expect(schema.safeParse({ workspaceId: deviceId }).success).toBe(false);
    }
    expect(toolArgsSchemas.workspace_info.safeParse({}).success).toBe(true);
    expect(toolArgsSchemas.file_read.safeParse({ path: "src/a.ts" }).success).toBe(true);
    expect(toolArgsSchemas.file_read.safeParse({ path: "src/a.ts", extra: 1 }).success).toBe(false);
    expect(
      toolArgsSchemas.file_propose_patch.safeParse({
        path: "a.txt",
        expectedHash: "a".repeat(64),
        edits: [{ oldText: "a", newText: "b" }],
      }).success,
    ).toBe(true);
    expect(
      toolArgsSchemas.file_propose_patch.safeParse({
        path: "a.txt",
        expectedHash: "not-a-hash",
        edits: [{ oldText: "a", newText: "b" }],
      }).success,
    ).toBe(false);
  });

  it("parses server messages and rejects tampered payloads", () => {
    const welcome = parseServerMessage(
      wire("server.welcome", {
        deviceId,
        serverTime: "2026-01-01T00:00:00.000Z",
        heartbeatIntervalMs: LIMITS.heartbeatIntervalMs,
        missedHeartbeatThreshold: LIMITS.missedHeartbeatThreshold,
        protocolVersion: 1,
        deviceName: "mac",
      }),
    );
    expect(welcome.ok).toBe(true);

    const bad = parseServerMessage(
      wire("server.welcome", {
        deviceId: "not-a-uuid",
        serverTime: "yesterday",
        heartbeatIntervalMs: -1,
        missedHeartbeatThreshold: 0,
        protocolVersion: 1,
        deviceName: "mac",
      }),
    );
    expect(bad.ok).toBe(false);
  });
});
