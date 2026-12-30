import React from "react";

export function Settings({ data, onClose, onClearChat, disabled }) {
  return <section className="pa-settings" aria-label="PA 设置">
    <header><h3>PA 设置</h3><button type="button" className="quiet" onClick={onClose}>关闭</button></header>
    <p className="muted">PA 可查看本机所有任务，查看的内容会发给 {data.model ?? "配置的模型"}{data.baseUrl && `（${data.baseUrl}）`}。</p>
    <details className="pa-danger">
      <summary>清除闲聊记录</summary>
      <p>清除未归属委托的消息正文。正在处理的消息及其引用会保留，待确认的派发草稿仍可确认。已发送给模型的内容无法收回。</p>
      <button type="button" disabled={disabled} onClick={onClearChat}>确认清除</button>
    </details>
  </section>;
}
