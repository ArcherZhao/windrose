import { useLayoutEffect, useRef, useState } from "react";

export function useInstructionFold(text, forceOpen = false) {
  const bubble = useRef(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const open = expanded || forceOpen;
  useLayoutEffect(() => {
    const element = bubble.current;
    if (!element) return;
    const measure = () => setOverflowing(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (open || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, open]);
  const foldable = open ? expanded : overflowing;
  return { bubble, overflowing, expanded, setExpanded, open, foldable };
}
