import { useCallback, useRef, useState } from "react";

function readStorage(key, fallback, validate) {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    if (validate && !validate(raw)) return fallback;
    return raw;
  } catch {
    return fallback;
  }
}

export function useLocalStorage(key, initialValue, validate) {
  const validateRef = useRef(validate);
  validateRef.current = validate;

  const [value, setValueState] = useState(() =>
    readStorage(key, initialValue, validate),
  );

  const setValue = useCallback(
    (next) => {
      setValueState((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        if (validateRef.current && !validateRef.current(resolved)) return prev;
        try {
          if (typeof window !== "undefined") {
            window.localStorage.setItem(key, resolved);
          }
        } catch {
          // Ignore storage write errors (disabled storage / quota)
        }
        return resolved;
      });
    },
    [key],
  );

  return [value, setValue];
}
