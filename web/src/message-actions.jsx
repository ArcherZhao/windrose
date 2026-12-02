import React from "react";
import { Button } from "./components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./components/ui/tooltip";
import "./message-actions.css";

export function ReplyAction({ icon: Icon, label, text, ...props }) {
  return <Tooltip>
    <TooltipTrigger render={<Button type="button" variant="ghost" size={text ? "xs" : "icon-xs"}
      className={text ? "reply-action reply-action-text" : "reply-action"} aria-label={label} {...props} />}>
      <Icon size={15} aria-hidden="true" />
      {text && <span className="reply-action-label">{text}</span>}
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>;
}
