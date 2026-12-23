import React from "react";
import Terminal from "lucide-react/icons/terminal";
import antigravityIcon from "./assets/tools/antigravity.png?no-inline";
import claudeIcon from "./assets/tools/claude.png?no-inline";
import codexIcon from "./assets/tools/codex.png?no-inline";
import deepseekIcon from "./assets/tools/deepseek.png?no-inline";
import hermesIcon from "./assets/tools/hermes.png?no-inline";
const toolIcons = new Map([
  ["antigravity", antigravityIcon],
  ["claude", claudeIcon],
  ["codex", codexIcon],
  ["deepseek", deepseekIcon],
  ["hermes", hermesIcon],
]);

export function ToolIcon({ tool }) {
  const icon = toolIcons.get(tool?.id);
  if (icon) return <img src={icon} width="22" height="22" alt="" />;
  const [initial] = tool?.name.trim() ?? "";
  if (initial) return <span className="composer-tool-initial" aria-hidden="true">{initial.toUpperCase()}</span>;
  return <Terminal size={18} aria-hidden="true" />;
}
