import type { FastifyServerOptions } from "fastify";

const messageLimit = 2_000;

/** Model SDK errors carry request and response bodies as extra properties. Log only an explicit set of fields. */
function serializeError(error: unknown) {
  if (!(error instanceof Error)) return { type: typeof error, message: "非 Error 异常", stack: "" };
  const { code, errorCode } = error as { code?: unknown; errorCode?: unknown };
  const message = error.message.slice(0, messageLimit);
  // The stack header repeats the whole message, so keep only its frames.
  const stack = (error.stack ?? "").split("\n").filter(line => /^\s+at /.test(line)).join("\n");
  return { type: error.name, message, stack,
    ...(typeof code === "string" ? { code } : {}), ...(typeof errorCode === "string" ? { errorCode } : {}) };
}

export const serviceLogger = { level: "warn", serializers: { err: serializeError } } satisfies FastifyServerOptions["logger"];
