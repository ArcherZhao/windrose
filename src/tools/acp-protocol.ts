import type { AnyMessage, client } from "@agentclientprotocol/sdk";

// Both drivers expose only the operations consumed by the dispatch and discovery paths.
export type Agent = Pick<ReturnType<ReturnType<typeof client>["connect"]>["agent"], "request" | "notify" | "attachSession">;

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
