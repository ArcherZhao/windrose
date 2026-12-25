import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { createApp, type ServiceConfig } from "../src/server/main.ts";
import { expectedWorkstationHeader } from "../src/server/request-input.ts";
import { runTool, UnconfirmedExitError } from "../src/tools/adapter.ts";

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createSmokeWorkstation(
  directory: string,
  entry: ServiceConfig["tools"][number],
  mode: "auto" | 1,
  { projectName, httpTimeoutMs, bindWorkstation = false, paApiKeyEnv }: {
    projectName: string;
    httpTimeoutMs: number;
    bindWorkstation?: boolean;
    paApiKeyEnv?: string;
  },
) {
  const config: ServiceConfig = {
    port: 0,
    databasePath: join(directory, "smoke.sqlite"),
    memory: { enabled: false },
    personalAgent: { enabled: false, apiKeyEnv: paApiKeyEnv },
    timeoutMs: 90_000,
    projects: [{ id: "smoke", name: projectName, cwd: directory }],
    tools: [{ ...entry, acpVersion: mode }],
  };
  let service: ReturnType<typeof createApp> | undefined;
  let base = "";
  let workstationUuid = "";
  let uncertainExit = false;

  function markUncertainExit() {
    uncertainExit = true;
  }

  async function http<T>(path: string, input?: object, expected = input ? 201 : 200, key = randomUUID()): Promise<T> {
    const response = await fetch(base + path, {
      signal: AbortSignal.timeout(httpTimeoutMs),
      ...(input && {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key,
          ...(workstationUuid ? { [expectedWorkstationHeader]: workstationUuid } : {}),
        },
        body: JSON.stringify(input),
      }),
    });
    const data = response.status === 204 ? undefined : await response.json();
    if (response.status !== expected) throw new HttpError(response.status, `${response.status}: ${data?.error ?? path}`);
    return data as T;
  }

  async function start() {
    service = createApp(config, {
      resumePairing: false,
      execute: async (tool, options) => {
        try {
          return await runTool(tool, options);
        } catch (error) {
          if (error instanceof UnconfirmedExitError) markUncertainExit();
          throw error;
        }
      },
    });
    base = await service.listen({ host: "127.0.0.1", port: 0 });
    if (bindWorkstation) {
      workstationUuid = (await http<{ workstationUuid: string }>("/api/bootstrap")).workstationUuid;
      assert.ok(workstationUuid, "工作机缺少身份");
    }
  }

  async function close() {
    try {
      await service?.close();
      service = undefined;
    } catch (error) {
      markUncertainExit();
      throw error;
    }
  }

  // The trace and any session readers are owned by the caller. It closes them
  // in the order required by the individual smoke scenario before cleanup.
  async function cleanup(observations: Record<string, unknown>) {
    if (uncertainExit) observations.retainedDirectory = directory;
    else await rm(directory, { recursive: true, force: true });
  }

  async function snapshot<T>(taskId: string): Promise<T> {
    const response = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/events`, {
      signal: AbortSignal.timeout(httpTimeoutMs),
    });
    if (!response.ok) throw new HttpError(response.status, `${response.status}: /api/tasks/${taskId}/events`);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`事件流在首帧快照前关闭: ${taskId}`);
        buffer += decoder.decode(value, { stream: true });
        for (const line of buffer.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const frame = JSON.parse(line.slice(6));
          if (frame.type === "snapshot") return frame as T;
        }
        const last = buffer.lastIndexOf("\n");
        if (last >= 0) buffer = buffer.slice(last + 1);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  return { start, close, http, snapshot, markUncertainExit, cleanup };
}
