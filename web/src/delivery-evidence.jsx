import React from "react";

const filesLabel = "工具报告的文件改动";
const testsLabel = "工具报告的测试调用";
const truncatedLabel = "记录可能截断。";

function formatTest({ label, status, exitCode }) {
  const state = status === "completed" ? "工具报告已完成" : "工具报告失败";
  return `${label} · ${state} · ${Number.isInteger(exitCode) ? `退出码 ${exitCode}` : "无退出码记录"}`;
}

export function DeliveryEvidence({ evidence, onCopy }) {
  const { files = [], tests = [], truncated } = evidence ?? {};
  const hasRecords = files.length > 0 || tests.length > 0;

  function copySummary() {
    const lines = [];
    if (files.length) lines.push(filesLabel, ...files.map(path => `- ${path}`));
    if (tests.length) lines.push(testsLabel, ...tests.map(test => `- ${formatTest(test)}`));
    if (truncated) lines.push(truncatedLabel);
    onCopy(lines.join("\n"), "已复制核对摘要。");
  }

  return <div className="delivery-evidence-body">
      {!hasRecords && <p className="muted">本轮暂无可核对记录。</p>}
      {files.length > 0 && <div>
        <p>{filesLabel}</p>
        <ul>{files.map(path => <li key={path}><code>{path}</code></li>)}</ul>
      </div>}
      {tests.length > 0 && <div>
        <p>{testsLabel}</p>
        <ul>{tests.map((test, index) => <li key={index}>{formatTest(test)}</li>)}</ul>
      </div>}
      {truncated && <p className="muted">{truncatedLabel}</p>}
      {hasRecords && <div className="actions">
        <button type="button" className="quiet" onClick={copySummary}>复制核对摘要</button>
      </div>}
  </div>;
}
