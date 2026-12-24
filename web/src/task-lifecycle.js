import { expectedWorkstationHeader } from "./memory-client.js";
import { blocksDispatch, canRestoreCommand, taskTitlePath } from "./pending-commands.js";
import { boundWorkstationPath } from "./workstation-scope.js";

export const taskLifecyclePath = /^\/api\/tasks\/([^/]+)\/lifecycle$/;
export const taskLifecycleActions = {
  archive: { label: "归档任务", lifecycle: "archived" },
  unarchive: { label: "恢复任务", lifecycle: "active" },
  delete: { label: "删除任务", lifecycle: "deleted" },
};

export function confirmTaskArchive(objective) {
  const title = typeof objective === "string" ? objective.replace(/\s+/g, " ").trim() : "";
  const characters = Array.from(title || "未命名任务");
  const summary = characters.length > 36 ? `${characters.slice(0, 35).join("")}…` : characters.join("");
  return window.confirm(`确认归档任务？\n可在「已归档任务」中恢复。\n\n任务「${summary}」`);
}

export function validateTaskLifecycleReceipt(command, receipt) {
  const taskId = taskLifecyclePath.exec(command.path)?.[1];
  const lifecycle = taskLifecycleActions[command.input?.action]?.lifecycle;
  if (!taskId || !lifecycle || receipt.taskId !== taskId || receipt.lifecycle !== lifecycle) {
    throw new Error("无法确认任务操作回执");
  }
}

export function validateTaskTitleReceipt(command, receipt) {
  const taskId = taskTitlePath.exec(command.path)?.[1];
  if (!taskId || receipt.taskId !== decodeURIComponent(taskId) || receipt.title !== command.input?.title) {
    throw new Error("无法确认任务标题回执");
  }
}

export function changeOverviewTaskLifecycle(client, workstationUuid, taskId, action, retryCommand) {
  return writeOverviewTaskCommand(client, workstationUuid, {
    path: `/api/tasks/${encodeURIComponent(taskId)}/lifecycle`, input: { action },
    label: taskLifecycleActions[action].label, validate: validateTaskLifecycleReceipt,
  }, retryCommand);
}

export function renameOverviewTask(client, workstationUuid, taskId, title, expectedTitle) {
  return writeOverviewTaskCommand(client, workstationUuid, {
    path: `/api/tasks/${encodeURIComponent(taskId)}/title`, input: { title, expectedTitle },
    label: "保存任务标题", validate: validateTaskTitleReceipt,
  });
}

const sameInput = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

// A task write from the overview, kept as a pending command until its receipt is checked.
async function writeOverviewTaskCommand(client, workstationUuid, { path, input, label, validate }, retryCommand) {
  const { api, workstation, pendingCommands, savePending, removePending, beginWrite, getBindingError } = client;
  const finish = beginWrite();
  if (!finish) throw new Error("工作机有操作正在提交，请稍后重试。");
  try {
    const bindingError = getBindingError();
    if (bindingError) throw bindingError;
    const commands = pendingCommands();
    let command = retryCommand ?? commands.find(entry => entry.path === path && !canRestoreCommand(entry));
    if (command && (command.path !== path || !workstation.matchesTarget(command) ||
        command.workstationUuid !== workstationUuid || !sameInput(command.input, input))) {
      throw new Error("同一任务有操作待核对，请先到目标工作机核对。");
    }
    if (!retryCommand && commands.some(entry => entry.key !== command?.key && blocksDispatch(entry))) {
      throw new Error("工作机有请求待核对，请先到目标工作机核对。");
    }
    const replay = Boolean(command);
    if (!command) {
      command = {
        key: crypto.randomUUID(), path, input, label, workstationUuid,
        ...(workstation.instanceId && { instanceId: workstation.instanceId }),
        ...(workstation.targetBinding && { targetBinding: workstation.targetBinding }),
      };
      try { savePending(command); }
      catch { throw new Error("浏览器无法暂存请求。请允许本地存储后重试。"); }
    }
    const headers = { [expectedWorkstationHeader]: workstationUuid };
    const request = (path, options) => api(boundWorkstationPath(path, workstationUuid), { ...options, headers: {
      ...options?.headers, ...headers,
    } }, workstation.instanceId);
    let receipt;
    let rejected = false;
    try {
      if (replay) {
        try { receipt = await request(`/api/commands/${encodeURIComponent(command.key)}`); }
        catch (error) {
          if (error.status !== 404 || error.errorCode !== "COMMAND_RECEIPT_MISSING" || !error.fromApi) throw error;
          if (!client.findPending(command.key)) {
            rejected = true;
            throw new Error("原请求已清理，工作机没有该回执。请刷新列表后重新确认。");
          }
          if (pendingCommands().some(entry => entry.key !== command.key && blocksDispatch(entry))) {
            throw new Error("工作机有其他请求待核对，请先到目标工作机核对。");
          }
        }
      }
      if (!receipt) {
        try {
          receipt = await request(path, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": command.key },
            body: JSON.stringify(command.input),
          });
        } catch (error) {
          if (error.fromApi && [400, 404, 409, 413, 415, 422].includes(error.status) &&
            !["WORKSTATION_IDENTITY_CHANGED", "TARGET_BINDING_CHANGED"].includes(error.errorCode)) {
            removePending(command.key);
            rejected = true;
          }
          throw error;
        }
      }
      validate(command, receipt);
      removePending(command.key);
      return receipt;
    } catch (error) {
      if (rejected) throw error;
      const failure = new Error(`${error.message}。可核对原操作回执。`, { cause: error });
      failure.command = command;
      throw failure;
    }
  } finally {
    finish();
  }
}
