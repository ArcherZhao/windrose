import React from "react";
import { Popover } from "@base-ui/react/popover";
import Info from "lucide-react/icons/info";
import { Button } from "./components/ui/button";
import { popoverSurfaceClassName } from "./components/ui/dropdown-menu.tsx";

export default function UsagePopover({ children }) {
  return <Popover.Root>
    <Popover.Trigger openOnHover aria-label="本轮信息" title="本轮信息"
      render={<Button type="button" variant="ghost" size="icon-xs" className="reply-action" />}>
      <Info size={15} aria-hidden="true" />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="usage-popover-positioner" align="start" sideOffset={6}>
        <Popover.Popup className={`usage-popover-panel ${popoverSurfaceClassName}`} aria-label="本轮信息" initialFocus={false}>
          {children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
