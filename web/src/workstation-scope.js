export function workstationPath(instanceId) {
  return typeof instanceId === "string" && /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(instanceId)
    ? `/w/${instanceId}/` : null;
}

export function boundWorkstationPath(path, uuid) {
  return uuid ? `/api/workstations/${encodeURIComponent(uuid)}${path}` : path;
}

function validShareOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.origin === origin && (url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)));
  } catch {
    return false;
  }
}

export function workstationScope(pathname, { targetBinding = null, shareOrigin = null } = {}) {
  const instanceId = /^\/w\/([^/]+)\/$/.exec(pathname)?.[1] ?? null;
  const instancePath = workstationPath(instanceId);
  if (!instancePath && (pathname === "/w" || pathname.startsWith("/w/"))) {
    throw new Error("无效的 Windrose 实例路径");
  }
  if ((targetBinding !== null || shareOrigin !== null) &&
    (!instanceId || !/^[a-f0-9]{64}$/.test(targetBinding) || !validShareOrigin(shareOrigin))) {
    throw new Error("无效的远端工作机目标绑定");
  }
  const homePath = instancePath ?? "/";
  const storagePrefix = targetBinding ? `windrose.relay.${instanceId}.${targetBinding}.`
    : instanceId ? `windrose.instance.${instanceId}.` : "windrose.";

  // Kept in origin-scoped storage (scheme, host and port) so other local ports never receive it.
  const localApprovalKey = storagePrefix + "localApprovalToken";
  const localChallengeKey = storagePrefix + "localApprovalChallenge";
  function readLocalApprovalToken() {
    if (targetBinding) return null;
    try { return globalThis.localStorage?.getItem(localApprovalKey) ?? null; } catch { return null; }
  }

  function taskLink(id, anchor = "", approvalId, workstationUuid) {
    if (!id) return homePath;
    const hash = anchor ? "#" + encodeURIComponent(anchor) : "";
    const assignmentId = /^assignment-(.+)$/.exec(anchor)?.[1];
    const approval = approvalId ? "&approval=" + encodeURIComponent(approvalId) +
      (assignmentId ? "&assignment=" + encodeURIComponent(assignmentId) : "") +
      (workstationUuid ? "&workstation=" + encodeURIComponent(workstationUuid) : "") : "";
    return homePath + "?task=" + encodeURIComponent(id) + approval + hash;
  }

  return {
    instanceId,
    targetBinding,
    shareOrigin,
    homePath,
    newTaskLink: homePath + "?new",
    toolsLink: homePath + "?tools",
    toolsLinkFor(toolId, projectId, anchor = "") {
      const params = ["tools"];
      if (toolId) params.push("tool=" + encodeURIComponent(toolId));
      if (projectId) params.push("project=" + encodeURIComponent(projectId));
      const hash = anchor ? "#" + encodeURIComponent(anchor) : "";
      return `${homePath}?${params.join("&")}${hash}`;
    },
    memoryLink: homePath + "?memory",
    personalAgentLink: homePath + "?pa",
    taskLink,
    shareTaskLink(id, anchor, currentOrigin, approvalId, workstationUuid) {
      return new URL(taskLink(id, anchor, approvalId, workstationUuid), shareOrigin ?? currentOrigin).href;
    },
    storageKey(key) {
      return storagePrefix + key;
    },
    saveLocalApprovalToken(token) {
      try { globalThis.localStorage?.setItem(localApprovalKey, token); } catch { /* The grant then lasts for this request only. */ }
    },
    // The pending challenge ID survives a reload or the reminder unmounting, so the page can still enter
    // the code or cancel its own challenge instead of waiting for it to expire.
    loadLocalApprovalChallenge(now = Date.now()) {
      try {
        const saved = JSON.parse(globalThis.sessionStorage?.getItem(localChallengeKey) ?? "null");
        const expiresAt = Date.parse(saved?.expiresAt);
        if (typeof saved?.challengeId === "string" && expiresAt > now) {
          return { challengeId: saved.challengeId, expiresAt: saved.expiresAt };
        }
        globalThis.sessionStorage?.removeItem(localChallengeKey);
      } catch { /* Storage unavailable or corrupt: start over. */ }
      return null;
    },
    saveLocalApprovalChallenge({ challengeId, expiresAt }) {
      try { globalThis.sessionStorage?.setItem(localChallengeKey, JSON.stringify({ challengeId, expiresAt })); } catch { /* Kept in memory only. */ }
    },
    clearLocalApprovalChallenge() {
      try { globalThis.sessionStorage?.removeItem(localChallengeKey); } catch { /* Nothing to clear. */ }
    },
    matchesTarget(command) {
      return (command?.instanceId ?? null) === instanceId && (command?.targetBinding ?? null) === targetBinding;
    },
    apiRequest(path, options, targetInstanceId = instanceId) {
      if (targetInstanceId !== instanceId) throw new Error("请求不属于当前 Windrose 实例");
      const scopedPath = homePath + path.slice(1);
      if (!path.startsWith("/api/") ||
        !new URL(scopedPath, "https://windrose.invalid").pathname.startsWith(homePath + "api/")) {
        throw new Error("无效的 Windrose 请求路径");
      }
      const scopedPost = instanceId && options?.method?.toUpperCase() === "POST";
      const approvalToken = readLocalApprovalToken();
      if (targetBinding || scopedPost || approvalToken) {
        const headers = new Headers(options?.headers);
        if (scopedPost) headers.set("X-Windrose-Instance", instanceId);
        if (targetBinding) headers.set("X-Windrose-Target-Binding", targetBinding);
        if (approvalToken) headers.set("X-Windrose-Local-Approval", approvalToken);
        options = { ...options, headers };
      }
      return { path: scopedPath, options };
    },
  };
}

export function publicWorkstationEntries(data) {
  if (!Array.isArray(data?.instances)) throw new Error("工作机列表响应无效。");
  const seen = new Set();
  return data.instances.map(entry => {
    const { id, name } = entry ?? {};
    const path = workstationPath(id);
    if (!path || typeof name !== "string" || !name.trim() || seen.has(id)) {
      throw new Error("工作机列表包含无效目标。");
    }
    seen.add(id);
    return { name, workstation: workstationScope(path) };
  });
}

export function remoteWorkstationEntries(data) {
  if (typeof data?.configured !== "boolean" || !Array.isArray(data.instances) ||
    (data.configured && !validShareOrigin(data.shareOrigin))) {
    throw new Error("工作机列表响应无效。");
  }
  if (!data.configured) return [];
  return data.instances.map(entry => {
    const { id, name, targetBinding } = entry ?? {};
    const path = workstationPath(id);
    if (!path || typeof name !== "string" || !name.trim() || !targetBinding) {
      throw new Error("工作机列表包含无效目标。");
    }
    return { name, workstation: workstationScope(path, { targetBinding, shareOrigin: data.shareOrigin }) };
  });
}

export function workstationHistoryState(workstation, name) {
  return { windroseWorkstation: {
    path: workstation.homePath, targetBinding: workstation.targetBinding, shareOrigin: workstation.shareOrigin, name,
  } };
}

export function workspaceFromHistory(path, state) {
  const entry = state?.windroseWorkstation;
  if (path === "/") return { workstation: workstationScope(path), name: null };
  if (entry?.path !== path || !entry.targetBinding) return null;
  try {
    return { workstation: workstationScope(path, entry), name: typeof entry.name === "string" ? entry.name : null };
  } catch {
    return null;
  }
}
