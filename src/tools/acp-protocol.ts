import { methods, type AnyMessage, type client } from "@agentclientprotocol/sdk";
import type { ToolWorkspace } from "./tool-workspace.ts";

// Both drivers expose only the operations consumed by the dispatch and discovery paths.
export type Agent = Pick<ReturnType<ReturnType<typeof client>["connect"]>["agent"], "request" | "notify" | "attachSession">;

type ActiveSession = ReturnType<Agent["attachSession"]>;
type GuardedSession = Pick<ActiveSession, "sessionId" | "prompt" | "nextUpdate" | "readText" | typeof Symbol.dispose>;
export type GuardedAgent = Pick<Agent, "request" | "notify"> & {
  attachSession(response: Parameters<Agent["attachSession"]>[0]): GuardedSession;
};

// Both protocol drivers share one boundary for workspace-sensitive requests.
// Cleanup must remain possible even after a directory replacement.
export function guardAgent(raw: Agent, workspace: ToolWorkspace): GuardedAgent {
  return {
    request(method, params, options) {
      if (method !== methods.agent.session.close) workspace.check();
      return raw.request(method, params, options);
    },
    notify(method, params) {
      if (method !== methods.agent.session.cancel) workspace.check();
      return raw.notify(method, params);
    },
    attachSession(response) {
      const session = raw.attachSession(response);
      return {
        sessionId: session.sessionId,
        prompt(content, options) {
          workspace.check();
          return session.prompt(content, options);
        },
        nextUpdate: session.nextUpdate.bind(session),
        readText() { return session.readText(); },
        [Symbol.dispose]() { session[Symbol.dispose](); },
      };
    },
  };
}

// v2 validates info before returning initialize. Keep only the matched wire version
// so a malformed v2 response can never select the v1 driver by exception type.
export function handshakeObserver() {
  let id: unknown;
  let done = false;
  let selectedV1 = false;
  return {
    outgoing(message: AnyMessage) {
      if (!done && "method" in message && message.method === "initialize" && "id" in message) id = message.id;
    },
    incoming(message: AnyMessage) {
      if (done || id == null || !("id" in message) || message.id !== id || "method" in message) return;
      done = true;
      if (message.jsonrpc !== "2.0" || "error" in message || !("result" in message)) return;
      const result = message.result;
      selectedV1 = !!result && typeof result === "object" &&
        "protocolVersion" in result && result.protocolVersion === 1;
    },
    get selectedV1() { return selectedV1; },
  };
}
