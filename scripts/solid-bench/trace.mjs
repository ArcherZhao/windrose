import assert from "node:assert/strict";

// Retain only events needed to identify the input and its presented frame.
export async function record(page) {
  const client = await page.context().newCDPSession(page);
  const events = [];
  client.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      if (/^(start-|ready-|AnimationFrame$|AnimationFrame::Presentation$|EventTiming$|Layout$|Paint$|UpdateLayoutTree$|FunctionCall$|EventDispatch$|RunMicrotasks$|FireAnimationFrame$|DroppedFrame$)/.test(event.name)) events.push(event);
    }
  });
  await client.send("Tracing.start", {
    categories: "devtools.timeline,blink.user_timing,disabled-by-default-devtools.timeline.frame",
    options: "record-as-much-as-possible",
  });
  return async () => {
    const done = new Promise(resolve => client.once("Tracing.tracingComplete", resolve));
    await client.send("Tracing.end");
    const result = await done;
    assert(!result.dataLossOccurred, "Trace buffer loss");
    await client.detach();
    return events.sort((a,b) => a.ts - b.ts);
  };
}

function unionMs(events, start, end) {
  let from = start, sum = 0;
  for (const event of events) {
    const finish = Math.min(end, event.ts + event.dur);
    sum += Math.max(0, finish - Math.max(from, event.ts));
    from = Math.max(finish, from);
  }
  return sum / 1000;
}

export function extract(events, count) {
  const marks = events.filter(e => e.name.startsWith("start-"));
  assert.equal(marks.length, count * 2);
  const starts = events.filter(e => e.name === "AnimationFrame" && e.ph === "b");
  const ends = events.filter(e => e.name === "AnimationFrame" && e.ph === "e");
  const displayed = events.filter(e => e.name === "AnimationFrame::Presentation");
  const inputs = events.filter(e => e.name === "EventTiming" && e.ph === "b");
  return marks.map((mark, i) => {
    const id = mark.name.slice(6);
    const type = id.startsWith("input") ? "keydown" : "pointerdown";
    const ready = events.find(e => e.name === "ready-" + id);
    assert(ready && ready.ts < (marks[i+1]?.ts ?? Infinity), "Missing visibility mark: " + id);
    const input = inputs.findLast(e => e.args.data.type === type && e.ts <= mark.ts && e.pid === mark.pid);
    assert(input && input.ts > (marks[i-1]?.ts ?? 0), "Missing EventTiming: " + id);
    // Match the earliest completed rendering update after the DOM became
    // visible. Dropped/coalesced frames have no presentation timestamp.
    const candidates = ends.filter(e => e.ts >= ready.ts && e.pid === mark.pid && e.ts < (marks[i+1]?.ts ?? Infinity));
    let present;
    for (const end of candidates) {
      const begin = starts.findLast(e => e.ts <= end.ts && e.pid === mark.pid && e.id2.local === end.id2.local);
      if (!begin) continue;
      present = displayed.find(e => e.pid === mark.pid && e.args.id === begin.args.id && e.ts >= end.ts);
      if (present) break;
    }
    const stop = present?.ts;
    assert(stop && stop < (marks[i+1]?.ts ?? Infinity), "No matched presentation: " + id);
    const slice = events.filter(e => e.ts < stop && e.ts >= input.ts && e.pid === mark.pid);
    const costs = pattern => unionMs(slice.filter(e => e.dur && e.tid === mark.tid && pattern.test(e.name)), input.ts, stop);
    return {
      id, ms: (stop-input.ts)/1000, ready: (ready.ts-input.ts)/1000,
      eventMs: input.args.data.duration, frameId: present.args.id,
      layout: costs(/^(Layout|UpdateLayoutTree)$/), paint: costs(/^Paint$/),
      script: costs(/^(FunctionCall|EventDispatch|RunMicrotasks|FireAnimationFrame)$/),
      dropped: slice.filter(e => e.name === "DroppedFrame").length,
    };
  });
}
