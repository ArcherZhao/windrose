import { createHash } from "node:crypto";

export function requestDigest(target: string, input: object) {
  return createHash("sha256").update(JSON.stringify(["POST", target, input])).digest("hex");
}
