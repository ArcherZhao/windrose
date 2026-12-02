// shadcn/ui Base Nova registry components adapted to the workspace CSS.
// Copyright (c) 2023 shadcn. See ai-elements.LICENSE.
import React from "react";

export function Message({ align = "start", ...props }) {
  return <div data-slot="message" data-align={align} {...props} />;
}

export function MessageContent(props) {
  return <div data-slot="message-content" {...props} />;
}

export function Bubble({ align = "start", variant = "default", ...props }) {
  return <div data-slot="bubble" data-align={align} data-variant={variant} {...props} />;
}

export function TraceLine({ status, ...props }) {
  return <span data-slot="trace-line" data-status={status} {...props} />;
}
