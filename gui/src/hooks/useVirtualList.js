import { useCallback, useEffect, useRef, useState } from "react";

export function useVirtualList({
  count,
  itemHeight = 22,
  overscan = 12,
  scrollRef,
}) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(260);
  const rafRef = useRef(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const updateViewport = () => {
      const nextHeight = el.clientHeight;
      if (nextHeight > 0) {
        setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      }
    };

    updateViewport();

    const handleScroll = () => {
      if (rafRef.current !== null || document.hidden) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const nextTop = el.scrollTop;
        setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
      });
    };

    el.addEventListener("scroll", handleScroll, { passive: true });

    let observer = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(updateViewport);
      observer.observe(el);
    }

    return () => {
      el.removeEventListener("scroll", handleScroll);
      if (observer) observer.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scrollRef]);

  const totalHeight = count * itemHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(scrollTop, maxScrollTop);
  const visibleCount = Math.ceil(viewportHeight / itemHeight);
  const rawStart = Math.floor(clampedScrollTop / itemHeight);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(count, rawStart + visibleCount + overscan);
  const offsetTop = startIndex * itemHeight;

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    const nextTop = el.scrollTop;
    setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
  }, [scrollRef]);

  return {
    startIndex,
    endIndex,
    totalHeight,
    offsetTop,
    scrollToBottom,
  };
}
