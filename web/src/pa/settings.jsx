import React, { useState } from "react";

/** Standing scope: what PA may show the model without asking each time. */
export function Settings({ data, write, onClose, onClearChat, disabled }) {
  const standing = data.standing ?? { projectIds: [], allowTasks: false };
  const [projectIds, setProjectIds] = useState(standing.projectIds);
  const [allowTasks, setAllowTasks] = useState(standing.allowTasks);
  const targets = data.targets ?? [];
  const narrowing = standing.projectIds.some(id => !projectIds.includes(id)) || standing.allowTasks && !allowTasks;
  // After a model change the default must be confirmed explicitly, even unchanged.
  const changed = narrowing || projectIds.some(id => !standing.projectIds.includes(id)) ||
    allowTasks !== standing.allowTasks || standing.recipientChanged === true;
  return <section className="pa-settings" aria-label="PA 设置">
    <header><h3>PA 可以看到什么</h3><button type="button" className="quiet" onClick={onClose}>关闭</button></header>
    <p className="muted">每条消息和必要的对话上下文会发给 {data.model ?? "模型"}{data.baseUrl && `（${data.baseUrl}）`}。
      下面选中的项目，PA 不必再问就能看到。</p>
    <fieldset disabled={disabled}>
      <legend>项目</legend>
      {targets.map(target => <label className="pa-check" key={target.projectId}>
        <input type="checkbox" checked={projectIds.includes(target.projectId)} onChange={event => {
          const checked = event.target.checked;
          setProjectIds(list => checked ? [...list, target.projectId] : list.filter(id => id !== target.projectId));
        }} />
        {target.name}{target.kind === "assistant" ? "（个人助理）" : ""}
        {targets.some(other => other.projectId !== target.projectId && other.name === target.name) && <small> · {target.projectId}</small>}
      </label>)}
      <label className="pa-check"><input type="checkbox" checked={allowTasks} onChange={event => setAllowTasks(event.target.checked)} />
        选中项目的任务列表与执行状态</label>
    </fieldset>
    <p className="muted">用 @ 引用的单个任务不受这里的限制。派发结果是否给 PA 看，在每张派发卡上单独选择。</p>
    {narrowing && <p className="pa-hint">缩小范围后，PA 之后读不到被移除的项目。已有对话、草稿和委托保持不变，其中已经出现的内容不会被删除。</p>}
    <div className="pa-actions">
      <button type="button" className="tool-primary" disabled={disabled || !changed}
        onClick={() => void write("/api/pa/standing", { projectIds, allowTasks }, onClose)}>
        {standing.recipientChanged && !narrowing && projectIds.length === standing.projectIds.length ? "确认此范围" : "保存"}</button>
    </div>
    <details className="pa-danger">
      <summary>清除闲聊记录</summary>
      <p>清除未归属委托的对话正文。委托、派发和原任务保留并照常运行；引用过这些消息的地方会显示“已不可读取”。正在处理的消息，以及仍被待处理消息或未确认草稿引用的消息会暂时保留。已发送给模型的内容无法收回。</p>
      <button type="button" disabled={disabled} onClick={onClearChat}>确认清除</button>
    </details>
  </section>;
}
