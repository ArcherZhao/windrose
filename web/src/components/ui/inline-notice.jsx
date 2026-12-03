import React from "react";

export function InlineNotice({ children, tone = "error" }) {
  return <div className="inline-notice" data-tone={tone}
    role={tone === "error" ? "alert" : "status"}>{children}</div>;
}
