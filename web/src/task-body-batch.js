// A successful response may contain only a prefix (the byte budget is shared).
// Cache only returned identities. The next batch starts at the first missing ID.
export async function readBodyBatch({ read, taskId, version, signal, refresh, stillNeeded = () => true }, targets) {
  const batch = [...new Map(targets.map(target => [target.id, target])).values()].slice(0, 24);
  function entry(target, content) {
    return [target.id, { taskId, state: target.state, resultId: target.resultId, version, ...content }];
  }
  async function fetchBatch(requested) {
    const data = await read(requested.map(target => target.id), signal);
    signal.throwIfAborted();
    const bodies = new Map(data.bodies?.map(body => [body.assignmentId, body]));
    return requested.flatMap(target => {
      const body = bodies.get(target.id);
      if (!body || body.result?.resultId !== target.resultId ||
        (data.version && data.version !== version && target.state !== "succeeded")) return [];
      return [entry(target, { body })];
    });
  }
  if (!batch.length) return [];
  let requested = batch;
  try {
    const found = await fetchBatch(batch);
    if (found.length) return found;
    const target = batch.find(stillNeeded);
    if (!target) return [];
    requested = [target];
    let single;
    try {
      single = await fetchBatch(requested);
    } finally {
      if (!signal.aborted && stillNeeded(target)) refresh();
    }
    return single.length ? single : [entry(target, { error: "工作机未返回匹配的派发正文。" })];
  } catch (error) {
    if (signal.aborted) return [];
    return requested.map(target => entry(target, { error: error.message }));
  }
}
