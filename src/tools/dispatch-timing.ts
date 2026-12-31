/** Boundaries of one execution, in the order they normally occur. */
export type DispatchMark = "prepared" | "spawned" | "initialized" | "discovered" | "opened" | "configured" | "written" |
  "inserted" | "output" | "terminal" | "delivered";

type Result = "succeeded" | "background_interrupted" | "rejected" | "stopped" | "timeout" | "failed";

// Tool IDs come from the workstation configuration, so any other name is not printed.
const knownTools = new Set(["codex", "claude", "hermes", "deepseek", "antigravity"]);

/** Measures one execution on the monotonic clock. Only stage names, durations and outcomes leave this class. */
export class DispatchTiming {
  private readonly marks = new Map<DispatchMark | "claimed", number>([["claimed", performance.now()]]);
  private launches = 0;
  private endedAt?: number;
  private outputUnattributed = false;

  /** The first occurrence counts. A repeated launch is only counted. */
  mark(name: DispatchMark) {
    if (name === "spawned") this.launches++;
    // Output seen before this instruction was written belongs to earlier work.
    if (name === "output" && !this.marks.has("written")) this.outputUnattributed = true;
    if (this.endedAt === undefined && !this.marks.has(name)) this.marks.set(name, performance.now());
  }

  end() { this.endedAt ??= performance.now(); }

  summary({ toolId, protocol, session, result, resultUnknown }: {
    toolId: string; protocol?: 1 | 2; session?: "new" | "resume" | "fork"; result: Result; resultUnknown?: boolean;
  }) {
    this.end();
    const { marks } = this;
    if (this.outputUnattributed || resultUnknown || (protocol === 2 && !marks.has("inserted"))) marks.delete("output");
    const between = (from: DispatchMark | "claimed", to: DispatchMark) => {
      const start = marks.get(from);
      const end = marks.get(to);
      return start === undefined || end === undefined ? null : Math.round((end - start) * 10) / 10;
    };
    const until = (from: number | undefined) => from === undefined ? null : Math.round((this.endedAt! - from) * 10) / 10;
    const [reached, reachedAt] = [...marks].at(-1)!;
    return {
      event: "dispatch_timing", tool: knownTools.has(toolId) ? toolId : "other", protocol: protocol ?? null, session: session ?? null,
      result, reached, launches: this.launches,
      ms: {
        prepare: between("claimed", "prepared"),
        launch: between("prepared", "spawned"),
        // Includes the discarded process when the handshake falls back to v1.
        initialize: between("spawned", "initialized"),
        discover: between("initialized", "discovered"),
        open: between(marks.has("discovered") ? "discovered" : "initialized", "opened"),
        configure: between("opened", "configured"),
        write: between("configured", "written"),
        // These three overlap: all start when the instruction was written.
        insert: between("written", "inserted"),
        firstOutput: between("written", "output"),
        turn: between("written", "terminal"),
        // Time after the answer was saved, spent waiting for background work.
        background: until(marks.get("delivered")),
        // From the last boundary to the end. For a failure, this is the stage that did not finish.
        afterReached: until(reachedAt),
        total: until(marks.get("claimed")),
      },
    };
  }
}
