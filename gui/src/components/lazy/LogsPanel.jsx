import { useLayoutEffect, useMemo, useRef } from "react";
import { useVirtualList } from "../../hooks/useVirtualList.js";
import { useT } from "../../i18n/index.jsx";

const LOG_ROW_HEIGHT = 22;

export default function LogsPanel({ messages }) {
  const t = useT();
  const scrollRef = useRef(null);
  const stickToBottomRef = useRef(true);

  const logs = useMemo(
    () => messages.filter((item) => item.type === "log"),
    [messages],
  );

  const { startIndex, endIndex, totalHeight, offsetTop, scrollToBottom } =
    useVirtualList({
      count: logs.length,
      itemHeight: LOG_ROW_HEIGHT,
      overscan: 12,
      scrollRef,
    });

  const lastLogId = logs.length > 0 ? logs[logs.length - 1]._id : 0;

  useLayoutEffect(() => {
    if (stickToBottomRef.current) {
      scrollToBottom();
    }
  }, [lastLogId, logs.length, scrollToBottom]);

  function handleScroll(event) {
    const el = event.currentTarget;
    const distanceFromBottom =
      el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom <= LOG_ROW_HEIGHT * 2;
  }

  const visibleLogs = logs.slice(startIndex, endIndex);

  return (
    <div className="log-lines" ref={scrollRef} onScroll={handleScroll}>
      {logs.length === 0 ? (
        <div className="log-lines__empty">{t("logs.empty")}</div>
      ) : (
        <div
          className="log-lines__spacer"
          style={{ height: `${totalHeight}px` }}
        >
          <div
            className="log-lines__window"
            style={{ transform: `translateY(${offsetTop}px)` }}
          >
            {visibleLogs.map((entry, idx) => (
              <div
                key={entry._id ?? startIndex + idx}
                className={`log-line log-line--${entry.level ?? "info"}`}
                title={entry.line}
              >
                {entry.line}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
