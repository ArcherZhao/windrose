import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { JsonToSseTransformStream } from "ai";
import type { FastifyReply } from "fastify";

const maximumSubscribers = 64;
const maximumPendingFrames = 8;
const heartbeatMs = 10_000;

type Subscription = {
  offer(event: unknown, terminal: boolean): void;
  close(): void;
};

export function createTaskEventStreams() {
  const subscriptions = new Map<string, Set<Subscription>>();
  let subscriberCount = 0;
  let closed = false;

  function subscribe(taskId: string, reply: FastifyReply, initial: () => unknown,
    project?: (snapshot: unknown) => unknown) {
    if (closed || subscriberCount >= maximumSubscribers) {
      void reply.code(503).header("Retry-After", "5").send({ error: "任务实时连接暂不可用" });
      return;
    }
    const pending = [initial()];
    const peers = subscriptions.get(taskId) ?? new Set<Subscription>();
    subscriptions.set(taskId, peers);
    let latest: unknown;
    let wake: (() => void) | undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stream: Readable;

    function stop() {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      peers.delete(subscription);
      subscriberCount -= 1;
      if (!peers.size) subscriptions.delete(taskId);
      pending.length = 0;
      latest = undefined;
      wake?.();
      reply.raw.off("close", close);
    }

    function close() {
      stop();
      stream.destroy();
    }

    const subscription: Subscription = {
      offer(event, terminal) {
        if (terminal) {
          if (pending.length >= maximumPendingFrames) return close();
          pending.push(event);
          latest = undefined;
        } else latest = event;
        wake?.();
      },
      close,
    };

    const source = new ReadableStream({
      async pull(controller) {
        let heartbeat = false;
        if (!pending.length && latest === undefined) {
          await new Promise<void>(resolve => {
            wake = resolve;
            timer = setTimeout(() => { heartbeat = true; resolve(); }, heartbeatMs);
            timer.unref();
          });
          wake = undefined;
          clearTimeout(timer);
        }
        if (stopped) return;
        // Compare with the last frame actually sent, never a coalesced frame.
        const frame = pending.length ? pending.shift() : latest;
        if (frame !== undefined) {
          if (frame === latest) latest = undefined;
          controller.enqueue(project ? project(frame) : frame);
        } else if (heartbeat) controller.enqueue({ type: "heartbeat" });
      },
      cancel: stop,
    }, { highWaterMark: 0 });
    stream = Readable.fromWeb(source.pipeThrough(new JsonToSseTransformStream())
      .pipeThrough(new TextEncoderStream()) as NodeReadableStream);
    peers.add(subscription);
    subscriberCount += 1;
    stream.once("close", stop);
    reply.raw.once("close", close);
    if (reply.raw.destroyed) return close();
    void reply.header("Cache-Control", "no-store, no-transform").header("X-Accel-Buffering", "no")
      .type("text/event-stream; charset=utf-8").send(stream);
  }

  return {
    subscribe,
    hasSubscribers(taskId: string) { return subscriptions.has(taskId); },
    subscribedKeys() { return [...subscriptions.keys()]; },
    publish(taskId: string, event: unknown, { terminal = false } = {}) {
      for (const subscription of subscriptions.get(taskId) ?? []) subscription.offer(event, terminal);
    },
    disconnect(taskId: string) {
      for (const subscription of subscriptions.get(taskId) ?? []) subscription.close();
    },
    close() {
      closed = true;
      for (const peers of subscriptions.values()) for (const subscription of peers) subscription.close();
    },
  };
}
