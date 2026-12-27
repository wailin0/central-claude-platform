import crypto from "node:crypto";
import type { WebSocket } from "ws";
import type { OperationError, Platform } from "@ccp/shared-types";
import {
  makeEnvelope,
  type Operation,
  type ServerMessageOf,
  type ServerMessageType,
} from "@ccp/protocol";
import type { Logger } from "@ccp/logging";
import { GatewayError, toOperationError } from "../errors.js";

export type DeviceConnection = {
  deviceId: string;
  displayName: string;
  platform: Platform;
  ws: WebSocket;
  helloDone: boolean;
  ready: boolean;
  connectedAt: number;
  lastHeartbeatAt: number;
  missedHeartbeats: number;
  remoteAddress: string;
  helloTimeout: ReturnType<typeof setTimeout> | null;
};

type PendingRequest = {
  requestId: string;
  deviceId: string;
  workspaceId: string | null;
  sessionId: string | null;
  createdAt: number;
  resolve: (value: unknown) => void;
  reject: (err: GatewayError) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type RegistryOptions = {
  logger: Logger;
  maxPendingPerDevice: number;
  /** Freshly checks the metadata store so revoked devices are rejected immediately. */
  isDeviceUsable(
    deviceId: string,
  ): { ok: true } | { ok: false; reason: "missing" | "revoked" | "account_disabled" };
  onRevokedDetected?(deviceId: string): void;
};

export class ConnectionRegistry {
  private readonly connections = new Map<string, DeviceConnection>();
  private readonly pending = new Map<string, PendingRequest>();

  constructor(private readonly opts: RegistryOptions) {}

  // ----- connections -------------------------------------------------------

  addConnection(conn: DeviceConnection): void {
    const existing = this.connections.get(conn.deviceId);
    if (existing && existing !== conn) {
      // Only one live connection per paired device. The newest wins.
      try {
        existing.ws.close(4001, "Replaced by a newer connection");
      } catch {
        /* ignore */
      }
    }
    this.connections.set(conn.deviceId, conn);
  }

  getConnection(deviceId: string): DeviceConnection | undefined {
    return this.connections.get(deviceId);
  }

  listConnections(): DeviceConnection[] {
    return [...this.connections.values()];
  }

  isReady(deviceId: string): boolean {
    const conn = this.connections.get(deviceId);
    return !!conn && conn.ready && conn.ws.readyState === 1;
  }

  removeConnection(deviceId: string, conn: DeviceConnection): boolean {
    if (this.connections.get(deviceId) !== conn) return false;
    this.connections.delete(deviceId);
    if (conn.helloTimeout) clearTimeout(conn.helloTimeout);
    return true;
  }

  connectedCount(): number {
    return [...this.connections.values()].filter((c) => c.ready).length;
  }

  // ----- outbound messages -------------------------------------------------

  send<K extends ServerMessageType>(
    deviceId: string,
    type: K,
    payload: ServerMessageOf<K>["payload"],
    correlationId?: string,
  ): boolean {
    const conn = this.connections.get(deviceId);
    if (!conn || conn.ws.readyState !== 1) return false;
    const envelope = makeEnvelope(type, payload, correlationId ? { correlationId } : {});
    try {
      conn.ws.send(JSON.stringify(envelope));
      return true;
    } catch (err) {
      this.opts.logger.warn("Failed to send message to device", {
        deviceId,
        type,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  // ----- request / response ------------------------------------------------

  requestDevice(
    deviceId: string,
    operation: Operation,
    timeoutMs: number,
    meta: { workspaceId?: string; sessionId?: string } = {},
  ): Promise<unknown> {
    const usable = this.opts.isDeviceUsable(deviceId);
    if (!usable.ok) {
      if (usable.reason === "revoked") this.opts.onRevokedDetected?.(deviceId);
      if (usable.reason === "account_disabled") {
        return Promise.reject(
          new GatewayError("ACCOUNT_DISABLED", "The account for this device is disabled", 403),
        );
      }
      return Promise.reject(
        new GatewayError(
          usable.reason === "revoked" ? "DEVICE_REVOKED" : "DEVICE_NOT_FOUND",
          usable.reason === "revoked" ? "Device has been revoked" : "Device is not paired",
          403,
        ),
      );
    }
    const conn = this.connections.get(deviceId);
    if (!conn || !conn.ready || conn.ws.readyState !== 1) {
      return Promise.reject(
        new GatewayError(
          "DEVICE_DISCONNECTED",
          "The local agent for this workspace is not connected",
          503,
        ),
      );
    }
    let pendingCount = 0;
    for (const p of this.pending.values()) if (p.deviceId === deviceId) pendingCount++;
    if (pendingCount >= this.opts.maxPendingPerDevice) {
      return Promise.reject(
        new GatewayError("TOO_MANY_PENDING", "Too many pending requests for this device", 429),
      );
    }

    const requestId = crypto.randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        this.send(deviceId, "agent.cancel", { requestId, reason: "timeout" });
        reject(new GatewayError("TIMEOUT", "The local agent did not respond in time", 504));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(requestId, {
        requestId,
        deviceId,
        workspaceId: meta.workspaceId ?? null,
        sessionId: meta.sessionId ?? null,
        createdAt: Date.now(),
        resolve,
        reject,
        timer,
      });

      const sent = this.send(deviceId, "agent.request", { operation }, requestId);
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(
          new GatewayError(
            "DEVICE_DISCONNECTED",
            "The local agent disconnected before the request was sent",
            503,
          ),
        );
      }
    });
  }

  /** Returns true if the correlation ID matched a pending request. Late/unknown responses return false. */
  handleResponse(
    correlationId: string,
    ok: boolean,
    result?: unknown,
    error?: OperationError,
  ): boolean {
    const entry = this.pending.get(correlationId);
    if (!entry) return false;
    this.pending.delete(correlationId);
    clearTimeout(entry.timer);
    if (ok) {
      entry.resolve(result);
    } else {
      entry.reject(
        new GatewayError(
          error?.code ?? "AGENT_ERROR",
          error?.message ?? "Local agent operation failed",
          502,
          error?.details,
        ),
      );
    }
    return true;
  }

  rejectPendingForDevice(deviceId: string, err: GatewayError): void {
    for (const [id, p] of this.pending) {
      if (p.deviceId !== deviceId) continue;
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  rejectPendingWhere(
    predicate: (p: { deviceId: string; workspaceId: string | null }) => boolean,
    err: GatewayError,
  ): void {
    for (const [id, p] of this.pending) {
      if (!predicate({ deviceId: p.deviceId, workspaceId: p.workspaceId })) continue;
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(err);
    }
  }

  cancelPendingForWorkspace(deviceId: string, workspaceId: string, err: GatewayError): void {
    this.rejectPendingWhere((p) => p.deviceId === deviceId && p.workspaceId === workspaceId, err);
  }

  pendingCount(): number {
    return this.pending.size;
  }
}

export function operationErrorFromUnknown(err: unknown): OperationError {
  return toOperationError(err);
}
