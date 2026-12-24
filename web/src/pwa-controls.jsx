import React, { useEffect, useState, useSyncExternalStore } from "react";
import Bell from "lucide-react/icons/bell";
import { inputImageByteLimit, readInputImage } from "../../src/server/input-image.ts";
import { instructionLimit } from "./composer-draft.js";
import { pwaRuntime } from "./pwa-runtime.js";

function keyBytes(value) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), character => character.charCodeAt(0));
}

function notificationTarget(workstation) {
  return workstation.targetBinding ?? (workstation.instanceId ? `remote-${workstation.instanceId}` : "local");
}

function readDeviceStorage(entryKey) {
  try { return JSON.parse(localStorage.getItem(entryKey)); } catch { return null; }
}

function subscribeDeviceStorage(notify) {
  window.addEventListener("storage", notify);
  return () => window.removeEventListener("storage", notify);
}

async function enableNotification({ capable, info, busy, setBusy, setStatus, workstation, targetKey, refresh, readDevice, label, api, saveDevice, setSubscribed }, approvalPreference) {
  if (!capable || !info?.publicKey || busy) return;
  setBusy(true);
  setStatus("");
  try {
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") throw new Error("浏览器未授权通知。");
    const runtime = await pwaRuntime();
    if (!runtime) throw new Error("当前入口未提供系统通知。");
    if (workstation.targetBinding) await runtime.revokeStaleNotifications(workstation.homePath, targetKey);
    const current = await refresh();
    if (!current.publicKey) throw new Error("工作机已暂停推送，仍可撤销已有设备。");
    const approvalAvailable = current.approvalNotifications === true && Boolean(workstation.instanceId) && !workstation.targetBinding;
    if (approvalPreference === true && !approvalAvailable) throw new Error("此工作机尚未启用审批通知。");
    const savedDevice = current.subscriptions.find(subscription => subscription.id === readDevice()?.id);
    const approvalNotifications = approvalAvailable && (approvalPreference ?? (savedDevice?.approvalNotifications === true));
    const key = keyBytes(current.publicKey);
    const registration = await runtime.notificationRegistration(targetKey);
    if (approvalNotifications && !await runtime.notificationApprovalSupport?.(registration)) {
      throw new Error("请更新并重开工作台，再开启审批通知。");
    }
    let subscription = await registration.pushManager.getSubscription();
    if (approvalPreference === false && !subscription) throw new Error("此设备的浏览器订阅已失效，请撤销该设备。");
    if (subscription) {
      const previousKey = new Uint8Array(subscription.options.applicationServerKey ?? []);
      if (previousKey.length !== key.length || previousKey.some((value, index) => value !== key[index])) {
        if (!await subscription.unsubscribe()) throw new Error("未能撤销旧订阅，请重试。");
        setSubscribed(false);
        subscription = null;
      }
    }
    await runtime.rememberNotification(registration, {
      homePath: workstation.homePath, targetBinding: workstation.targetBinding, publicKey: current.publicKey,
    });
    const created = !subscription;
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    try {
      const saved = await api("/api/push/subscriptions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...subscription.toJSON(), label: label.trim() || savedDevice?.label || "当前设备",
          ...(current.approvalNotifications === true ? { approvalNotifications } : {}) }),
      });
      if (typeof saved?.id !== "string") throw new Error("工作机未返回通知订阅标识。");
      saveDevice({ id: saved.id });
    } catch (error) {
      if (created) await subscription.unsubscribe().catch(() => {});
      throw error;
    }
    setSubscribed(true);
    setStatus(approvalNotifications ? "已开启此设备的审批通知。" : approvalPreference === false
      ? "已关闭此设备的审批通知。" : "已开启此工作机的系统通知。");
    await refresh();
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
}

async function disableNotification({ busy, setBusy, setStatus, readDevice, disableBrowserSubscription, revoke, saveDevice, capable, refresh }, id = null) {
  if (busy) return;
  setBusy(true);
  setStatus("");
  try {
    const current = readDevice();
    if (!id) {
      await disableBrowserSubscription();
      try {
        if (current?.id) await revoke(current.id);
        saveDevice(null);
      } catch (error) {
        setStatus(`此设备已取消接收。工作机尚未确认撤销：${error.message}`);
        return;
      }
    } else {
      await revoke(id);
      if (id === current?.id) {
        saveDevice(null);
        if (capable) await disableBrowserSubscription().catch(() => {});
      }
    }
    setStatus("已撤销该通知订阅。");
    await refresh();
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
}

async function updatePaNotifications({ currentDevice, setBusy, setStatus, existingRegistration, api, refresh }, enabled) {
  setBusy(true);
  setStatus("");
  try {
    const runtime = await pwaRuntime();
    const registration = runtime && await existingRegistration(runtime);
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) throw new Error("当前浏览器订阅已失效，请重新开启系统通知。");
    if (enabled && !await runtime.notificationPaSupport?.(registration)) {
      await registration.update();
      throw new Error("请更新并重开工作台，再开启 PA 提醒。");
    }
    const result = await api("/api/pa/attention/device", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: currentDevice.id, enabled,
        subscription: { ...subscription.toJSON(), label: currentDevice.label },
      }),
    });
    if (result.enabled !== enabled) throw new Error("请刷新设备列表后重新核对 PA 提醒设置。");
    await refresh();
    setStatus(enabled ? "已开启此设备的 PA 提醒。" : "已关闭此设备的 PA 提醒。");
  } catch (error) {
    setStatus(error.message);
  } finally {
    setBusy(false);
  }
}

export function PwaNotifications({ workstation, api, compact }) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState(null);
  const [subscribed, setSubscribed] = useState(false);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState("");
  const targetKey = notificationTarget(workstation);
  const entryKey = workstation.storageKey("push.device");
  const capable = window.isSecureContext && "serviceWorker" in navigator &&
    "PushManager" in window && "Notification" in window;
  const [device, setDevice] = useState(null);
  // Storage can be changed in another tab. React needs a subscribed scalar snapshot for the display.
  const storedDeviceId = useSyncExternalStore(subscribeDeviceStorage, () => {
    const id = readDeviceStorage(entryKey)?.id;
    return typeof id === "string" ? id : null;
  });
  const deviceId = device?.id ?? storedDeviceId;

  function readDevice() {
    return device ?? readDeviceStorage(entryKey);
  }

  function saveDevice(value) {
    setDevice(value);
    try {
      if (value) localStorage.setItem(entryKey, JSON.stringify(value));
      else localStorage.removeItem(entryKey);
    } catch { /* Browser subscription controls remain available in this window. */ }
  }

  async function existingRegistration(runtime) {
    const scope = runtime.notificationScope(targetKey);
    const registration = await navigator.serviceWorker.getRegistration(scope);
    return registration?.scope === scope ? registration : null;
  }

  async function refresh() {
    const state = await api("/api/push");
    if (!state || (typeof state.publicKey !== "string" && state.publicKey !== null) ||
        !Array.isArray(state.subscriptions)) throw new Error("通知响应无效。");
    setInfo(state);
    return state;
  }

  useEffect(() => {
    if (!workstation.targetBinding || !("serviceWorker" in navigator)) return;
    void pwaRuntime().then(runtime =>
      runtime?.revokeStaleNotifications?.(workstation.homePath, targetKey)
    ).catch(() => {});
  }, [workstation.homePath, workstation.targetBinding, targetKey]);

  useEffect(() => {
    if (!open) return;
    void refresh().catch(error => setStatus(error.message));
    if (!capable) return;
    void pwaRuntime().then(async runtime => {
      if (runtime) {
        const registration = await existingRegistration(runtime);
        setSubscribed(Boolean(await registration?.pushManager.getSubscription()));
      }
    }).catch(error => setStatus(error.message));
  }, [open, capable]);

  async function revoke(id) {
    await api("/api/push/subscriptions/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
  }

  function enable(approvalPreference) {
    return enableNotification({ capable, info, busy, setBusy, setStatus, workstation, targetKey, refresh,
      readDevice, label, api, saveDevice, setSubscribed }, approvalPreference);
  }

  async function disableBrowserSubscription() {
    const runtime = await pwaRuntime();
    if (!runtime) throw new Error("无法读取当前浏览器订阅。");
    const registration = await existingRegistration(runtime);
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription && !await subscription.unsubscribe()) throw new Error("当前浏览器未取消订阅，请重试。");
    if (registration) {
      await runtime.rememberNotification(registration, null).catch(() => {});
      await registration.unregister();
    }
    setSubscribed(false);
  }

  function disable(id = null) {
    return disableNotification({ busy, setBusy, setStatus, readDevice, disableBrowserSubscription,
      revoke, saveDevice, capable, refresh }, id);
  }

  const currentDevice = info?.subscriptions.find(subscription => subscription.id === deviceId);
  const approvalEnabled = currentDevice?.approvalNotifications === true;
  const paEnabled = currentDevice?.paNotifications === true;
  const canSetPa = !workstation.instanceId && !workstation.targetBinding && info?.paNotifications === true;

  function setPaNotifications(enabled) {
    if (busy || !canSetPa || !currentDevice || !subscribed) return;
    return updatePaNotifications({ currentDevice, setBusy, setStatus, existingRegistration, api, refresh }, enabled);
  }

  const directRemote = Boolean(workstation.instanceId) && !workstation.targetBinding;
  const canSubscribeApprovals = directRemote && info?.approvalNotifications === true;
  return <details className={`pwa-control pwa-notifications${compact ? " pwa-notifications-compact" : ""}`} open={open}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary aria-label="工作机通知" title={compact ? "工作机通知" : undefined}>
      {compact ? <Bell size={16} aria-hidden="true" /> : <><Bell size={14} aria-hidden="true" />工作机通知</>}
    </summary>
    <div className="pwa-notification-panel">
    {capable ? <>
      <label>设备名称 <input value={label} maxLength={80} onChange={event => setLabel(event.target.value)} /></label>
      <button type="button" onClick={() => void enable()} disabled={busy || !info?.publicKey}>在此设备开启</button>
      {canSetPa && subscribed && currentDevice && <>
        <p>仅在任务长时间未见进展时提醒。</p>
        <button type="button" onClick={() => void setPaNotifications(!paEnabled)} disabled={busy}>
          {paEnabled ? "关闭此设备的 PA 提醒" : "开启此设备的 PA 提醒"}
        </button>
      </>}
      {info?.publicKey && !directRemote && <p>请在已认证的远程工作台单独设置审批通知。</p>}
      {info?.publicKey && directRemote && !canSubscribeApprovals && <p>工作机未启用审批推送，请在任务页查看待审批请求。</p>}
      {canSubscribeApprovals && <>
        {!approvalEnabled && <p>普通通知不含审批提醒，请单独开启。</p>}
        <button type="button" onClick={() => void enable(!approvalEnabled)} disabled={busy}>
          {approvalEnabled ? "关闭此设备的审批通知" : "开启此设备的审批通知"}
        </button>
      </>}
      {(subscribed || deviceId) && <button type="button" onClick={() => void disable()} disabled={busy}>关闭此设备</button>}
    </> : <p>此浏览器环境未提供系统推送。仍可在已打开的工作台查看状态。</p>}
    {info?.publicKey === null && <p>工作机已暂停推送，仍可撤销已有设备。</p>}
    {info?.subscriptions.length > 0 && <ul>
      {info.subscriptions.map(subscription => <li key={subscription.id}>
        <span>{subscription.label} · {new Date(subscription.createdAt).toLocaleString()}</span>
        <button type="button" onClick={() => void disable(subscription.id)} disabled={busy}>撤销设备</button>
      </li>)}
    </ul>}
    {status && <p role="status">{status}</p>}
    </div>
  </details>;
}

export function usePwaBadge(workstation, bootstrap, connection) {
  useEffect(() => {
    if (workstation.targetBinding || !bootstrap || connection.state !== "online" ||
      !matchMedia("(display-mode: standalone), (display-mode: window-controls-overlay)").matches) return;
    const update = () => {
      if (document.hidden || !document.hasFocus()) return;
      const blocked = bootstrap.queue.needsCheckCount > 0;
      const result = blocked ? navigator.setAppBadge?.() : navigator.clearAppBadge?.();
      result?.catch(() => {});
    };
    update();
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [workstation, bootstrap, connection.state]);
}

export function PwaTitlebar({ target, connection }) {
  const overlay = navigator.windowControlsOverlay;
  const [geometry, setGeometry] = useState({ visible: false, room: false });
  useEffect(() => {
    if (!overlay) return;
    const onGeometry = () => setGeometry({ visible: overlay.visible, room: overlay.getTitlebarAreaRect().width >= 190 });
    overlay.addEventListener("geometrychange", onGeometry);
    onGeometry();
    return () => overlay.removeEventListener("geometrychange", onGeometry);
  }, [overlay]);
  useEffect(() => {
    document.documentElement.classList.toggle("pwa-overlay-visible", geometry.visible);
    return () => document.documentElement.classList.remove("pwa-overlay-visible");
  }, [geometry.visible]);
  return geometry.visible && geometry.room && <div className="pwa-titlebar">
    <span>{target}</span><span>{connection}</span>
  </div>;
}

async function readImport(files, runtime) {
  if (!files.length || files.length > 3) throw new Error("一次可导入一份交接材料和一张截图。");
  const item = { text: "", image: null };
  for (const file of files) {
    if (/\.windrose$/iu.test(file.name)) {
      if (item.text) throw new Error("一次可导入一份交接文本。");
      const { text, sourceUrl } = await runtime.parseHandoff(file);
      item.text = sourceUrl ? `原结果：${sourceUrl}\n\n${text}` : text;
    } else if (file.type === "text/plain" || file.type === "text/uri-list") {
      if (item.text) throw new Error("一次可导入一份交接文本。");
      if (file.size > instructionLimit * 4) throw new Error("交接文本过长。");
      item.text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    } else {
      if (item.image || !["image/png", "image/jpeg"].includes(file.type) || file.size > inputImageByteLimit) {
        throw new Error("请选择一张大小合规的 PNG 或 JPEG 截图。");
      }
      const dimensions = readInputImage(new Uint8Array(await file.arrayBuffer()), file.type);
      if (!dimensions) throw new Error("截图格式或尺寸无效。");
      item.image = { file, mimeType: file.type, ...dimensions };
    }
  }
  if ((!item.text.trim() && !item.image) || item.text.length > instructionLimit ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(item.text)) throw new Error("交接文本为空、过长或格式无效。");
  return item;
}

export function PwaImport({ files, onFiles, onApply, targetLabel, projectLabel, canApply, replacingImage, busy }) {
  const [contents, setContents] = useState(null);
  const [error, setError] = useState("");
  const [imageUrl, setImageUrl] = useState(null);
  useEffect(() => {
    setContents(null);
    setError("");
    if (!files?.length) return;
    let current = true;
    void pwaRuntime().then(runtime => {
      if (!runtime) throw new Error("当前入口未提供 PWA 交接资源。");
      return readImport(files, runtime);
    }).then(result => {
      if (current) setContents({ ...result, files });
    }, failure => { if (current) setError(failure.message); });
    return () => { current = false; };
  }, [files]);
  useEffect(() => {
    const image = contents?.image;
    if (!image) return;
    const url = URL.createObjectURL(image.file);
    setImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [contents]);
  const ready = contents?.files === files;
  return <section className="pwa-import" aria-label="系统交接">
    <label className="quiet pwa-file-label">导入交接文件
      <input type="file" accept=".windrose,image/png,image/jpeg" disabled={busy}
        onChange={event => {
          const selected = [...event.currentTarget.files];
          event.currentTarget.value = "";
          if (selected.length) onFiles(selected);
        }} />
    </label>
    {files?.length > 0 && <div className="composer-file-picker">
      <strong>交接预览</strong>
      <p className="muted">{targetLabel} · {projectLabel || "请先选择项目"}</p>
      {ready ? <>
        {contents.text && <pre tabIndex={0}>{contents.text}</pre>}
        {contents.image && imageUrl && <img src={imageUrl} alt="待导入截图" />}
        <button type="button" disabled={!canApply || busy} onClick={() => {
          const issue = onApply(contents);
          if (issue) setError(issue);
          else onFiles(null);
        }}>{contents.image && replacingImage ? "填入草稿并替换截图" : "填入草稿"}</button>
      </> : !error && <p role="status">正在读取交接材料…</p>}
      {error && <p role="alert">{error}</p>}
      <button type="button" className="quiet" onClick={() => onFiles(null)}>关闭交接预览</button>
    </div>}
  </section>;
}
