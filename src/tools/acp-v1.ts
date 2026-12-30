import { client, methods, type ndJsonStream } from "@agentclientprotocol/sdk";
import type { Agent } from "./acp-protocol.ts";
import { normalizeAuthStatus, normalizeQuotaStatus, type AcpAuthStatus, type AcpQuotaStatus } from "./acp-status.ts";

type Handler = (context: { params: unknown; signal: AbortSignal }) => Promise<unknown>;

export function connectV1(stream: ReturnType<typeof ndJsonStream>, options: {
  onAuthStatusUpdate?: (status: AcpAuthStatus) => void;
  onQuotaStatusUpdate?: (status: AcpQuotaStatus) => void;
  onSessionMetadataUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
}, permission: Handler, form: Handler) {
  const app = client({ name: "windrose" })
    .onRequest(methods.client.session.requestPermission, (raw: unknown) => raw, permission)
    .onRequest(methods.client.elicitation.create, (raw: unknown) => raw, form);
  if (options.onAuthStatusUpdate) {
    app.onNotification(methods.client.auth.statusUpdate, (raw: unknown) => raw, context => {
      const parsed = normalizeAuthStatus(context.params);
      if (parsed) options.onAuthStatusUpdate?.(parsed);
    });
  }
  if (options.onQuotaStatusUpdate) {
    app.onNotification("quota/status_update", (raw: unknown) => raw, context => {
      const parsed = normalizeQuotaStatus(context.params);
      if (parsed) options.onQuotaStatusUpdate?.(parsed);
    });
  }
  if (options.onSessionMetadataUpdate) {
    app.onNotification(methods.client.session.update, (raw: unknown) => raw, context => {
      const params = context.params as { sessionId?: unknown; update?: unknown } | undefined;
      if (typeof params?.sessionId !== "string" || !params.update || typeof params.update !== "object") return;
      const update = params.update as Record<string, unknown>;
      if (update.sessionUpdate === "available_commands_update" || update.sessionUpdate === "session_info_update") {
        options.onSessionMetadataUpdate?.(params.sessionId, update);
      }
    });
  }
  const connection = app.connect(stream);
  return connection as unknown as Omit<typeof connection, "agent"> & { agent: Agent };
}
