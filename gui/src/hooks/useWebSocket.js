import { useCallback, useEffect, useRef, useState } from "react";

function parseMessage(raw, id) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { type: "raw", text: raw, _id: id };
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return { ...parsed, _id: id };
  }

  return { type: "raw", text: String(raw), _id: id };
}

export function useWebSocket(
  path,
  {
    maxMessages = 500,
    reconnectMs = 2000,
    batch = false,
    paused = false,
    enabled = true,
  } = {},
) {
  const [connected, setConnected] = useState(false);
  const [messages, setMessages] = useState([]);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);

  const wsRef = useRef(null);
  const timerRef = useRef(null);
  const activeRef = useRef(true);
  const idRef = useRef(0);
  const pendingRef = useRef([]);
  const rafRef = useRef(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const flushPending = useCallback(() => {
    rafRef.current = null;
    if (pendingRef.current.length === 0) return;

    const incoming = pendingRef.current;
    pendingRef.current = [];

    setMessages((prev) => {
      const next = prev.concat(incoming);
      return next.length > maxMessages
        ? next.slice(next.length - maxMessages)
        : next;
    });
  }, [maxMessages]);

  useEffect(() => {
    if (!batch || typeof requestAnimationFrame !== "function") return;

    if (paused) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      return;
    }

    if (pendingRef.current.length > 0 && rafRef.current === null) {
      rafRef.current = requestAnimationFrame(flushPending);
    }
  }, [batch, paused, flushPending]);

  const enqueueMessage = useCallback(
    (msg) => {
      if (!batch || typeof requestAnimationFrame !== "function") {
        setMessages((prev) => {
          const next = [...prev, msg];
          return next.length > maxMessages
            ? next.slice(next.length - maxMessages)
            : next;
        });
        return;
      }

      const queue = pendingRef.current;
      queue.push(msg);
      if (queue.length > maxMessages) {
        queue.splice(0, queue.length - maxMessages);
      }

      if (
        !pausedRef.current &&
        !(typeof document !== "undefined" && document.hidden) &&
        rafRef.current === null
      ) {
        rafRef.current = requestAnimationFrame(flushPending);
      }
    },
    [batch, flushPending, maxMessages],
  );

  const connect = useCallback(() => {
    if (!activeRef.current) return;

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${window.location.host}${path}`;
    const ws = new WebSocket(url);
    wsRef.current = ws;

    ws.onopen = () => {
      if (wsRef.current === ws) {
        setConnected(true);
        setReconnectAttempt(0);
      }
    };

    ws.onmessage = (event) => {
      if (wsRef.current !== ws) return;
      idRef.current += 1;
      const msg = parseMessage(event.data, idRef.current);
      enqueueMessage(msg);
    };

    ws.onclose = () => {
      if (wsRef.current !== ws) return;
      setConnected(false);
      if (activeRef.current) {
        setReconnectAttempt((prev) => prev + 1);
        timerRef.current = setTimeout(connect, reconnectMs);
      }
    };

    ws.onerror = () => {
      if (wsRef.current === ws) {
        ws.close();
      }
    };
  }, [enqueueMessage, path, reconnectMs]);

  useEffect(() => {
    if (!enabled) {
      activeRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      pendingRef.current = [];
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.close();
      }
      setConnected(false);
      return undefined;
    }

    activeRef.current = true;
    connect();

    return () => {
      activeRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      pendingRef.current = [];
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) {
        ws.close();
      }
      setConnected(false);
    };
  }, [connect, enabled]);

  const send = useCallback((data) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(data);
      return true;
    }
    return false;
  }, []);

  return { connected, messages, send, reconnectMs, reconnectAttempt };
}
