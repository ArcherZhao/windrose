const managementPath = "/api/project-management";

export function projectDirectoryCandidates(scans, projects) {
  const registered = new Set(projects.filter(project => !(project.archived && project.directoryUnavailable))
    .map(project => project.cwd));
  const candidates = new Map();
  for (const [toolId, scan] of scans) {
    for (const { cwd } of scan.directories ?? []) {
      if (registered.has(cwd)) continue;
      if (!candidates.has(cwd)) candidates.set(cwd, []);
      candidates.get(cwd).push(toolId);
    }
  }
  return [...candidates].sort(([left], [right]) => left.localeCompare(right));
}

export function projectMutationStore(prefix, getStorage = () => localStorage) {
  const fallback = new Map();
  function write(key, label) {
    try {
      const storage = getStorage();
      if (label) storage.setItem(prefix + key, label);
      else storage.removeItem(prefix + key);
      fallback.delete(key);
    } catch {
      fallback.set(key, label);
    }
  }
  return {
    list() {
      const pending = new Map();
      try {
        const storage = getStorage();
        const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
        for (const item of keys) {
          if (!item?.startsWith(prefix)) continue;
          const key = item.slice(prefix.length);
          const label = storage.getItem(item);
          if (/^[0-9a-f-]{36}$/.test(key) && label) pending.set(key, label);
        }
      } catch {
        // The current workspace can still reconcile requests without browser storage.
      }
      for (const [key, label] of fallback) {
        if (label) pending.set(key, label);
        else pending.delete(key);
      }
      return pending;
    },
    add(key, label) { write(key, label); },
    remove(key) { write(key, null); },
    affects(event) {
      if (event.key !== null && !event.key?.startsWith(prefix)) return false;
      try { return event.storageArea === getStorage(); } catch { return false; }
    },
  };
}

export async function saveProject(request, pending, projectId, input, label) {
  const path = managementPath + "/projects" + (projectId ? "/" + encodeURIComponent(projectId) : "");
  const key = crypto.randomUUID();
  pending.add(key, label);
  try {
    const receipt = await request(path, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(input),
    });
    if (typeof receipt.projectId !== "string") throw new Error("无法确认项目是否已保存");
    pending.remove(key);
    return receipt;
  } catch (error) {
    if (error.status === 401 || error.status === 403 || (error.fromApi && error.status >= 400 && error.status < 500) ||
        error.errorCode === "TARGET_BINDING_CHANGED" || error.errorCode === "ECS_AUTH_REQUIRED") {
      pending.remove(key);
    }
    throw error;
  }
}

export async function checkProjectMutation(request, pending, key) {
  const receipt = await request("/api/commands/" + encodeURIComponent(key));
  if (typeof receipt.projectId !== "string") throw new Error("无法核对项目保存回执");
  pending.remove(key);
}
