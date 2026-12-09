import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../i18n/index.jsx";
import { EASE } from "../lib/motion.js";
import Emblem from "./Emblem.jsx";
import IntroDial from "./intro/IntroDial.jsx";
import {
  E,
  FAST,
  HANDOFF_AT_MS,
  LOCK_AT_MS,
  NORMAL,
  computeFlip,
  dialStartSize,
  irisEndRadius,
  isRectUsable,
  skipRate,
} from "./intro/introTimeline.js";

const INTRO_STORAGE_KEY = "sentinel-intro-seen";
const IGNORED_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);
export const ANCHOR_SELECTOR =
  ".app-header .header-brand .emblem__mark .emblem__svg";

export function shouldPlayIntro(isLite) {
  if (typeof window === "undefined") return false;
  if (isLite) return false;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
    return false;
  }

  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("intro") === "1") {
      return true;
    }
  } catch {
    // Ignore malformed query string
  }

  try {
    if (window.sessionStorage.getItem(INTRO_STORAGE_KEY) === "1") {
      return false;
    }
  } catch {
    // Ignore restricted sessionStorage
  }

  return true;
}

export function markIntroSeen() {
  try {
    window.sessionStorage.setItem(INTRO_STORAGE_KEY, "1");
  } catch {
    // Ignore restricted sessionStorage
  }
}

function supportsIrisMask() {
  if (typeof CSS === "undefined") return false;
  const hasRegister = typeof CSS.registerProperty === "function";
  const hasMask =
    typeof CSS.supports === "function" &&
    (CSS.supports(
      "mask-image",
      "radial-gradient(circle, transparent 0px, #000 10px)",
    ) ||
      CSS.supports(
        "-webkit-mask-image",
        "radial-gradient(circle, transparent 0px, #000 10px)",
      ));
  return hasRegister && hasMask;
}

function readOpacity(el) {
  if (!el) return 0;
  const raw = Number.parseFloat(window.getComputedStyle(el).opacity);
  return Number.isFinite(raw) ? raw : 1;
}

export default function IntroSequence({ phase, onHandoff, onComplete }) {
  const t = useT();
  const [d0] = useState(() =>
    typeof window !== "undefined"
      ? dialStartSize(window.innerWidth, window.innerHeight)
      : 1000,
  );
  const [locked, setLocked] = useState(false);
  const [settled, setSettled] = useState(false);
  const [handoffActive, setHandoffActive] = useState(false);

  const rootRef = useRef(null);
  const veilRef = useRef(null);
  const stageRef = useRef(null);
  const flightXRef = useRef(null);
  const flightYRef = useRef(null);
  const dialARef = useRef(null);
  const dialBRef = useRef(null);
  const northRef = useRef(null);
  const wordRef = useRef(null);
  const hintRef = useRef(null);

  const lockTimerRef = useRef(null);
  const handoffTimerRef = useRef(null);
  const rafIdRef = useRef(null);
  const handoffStartedRef = useRef(false);
  const skipPendingRef = useRef(false);
  const doneRef = useRef(false);
  const unmountedRef = useRef(false);
  const animsRef = useRef([]);
  const fallbackAnchorAnimRef = useRef(null);
  const handoffContextRef = useRef(null);
  const resizeHandlerRef = useRef(null);

  const onHandoffRef = useRef(onHandoff);
  onHandoffRef.current = onHandoff;
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const clearTimers = useCallback(() => {
    if (lockTimerRef.current !== null) {
      window.clearTimeout(lockTimerRef.current);
      lockTimerRef.current = null;
    }
    if (handoffTimerRef.current !== null) {
      window.clearTimeout(handoffTimerRef.current);
      handoffTimerRef.current = null;
    }
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  }, []);

  const removeResizeListener = useCallback(() => {
    if (resizeHandlerRef.current) {
      window.removeEventListener("resize", resizeHandlerRef.current);
      resizeHandlerRef.current = null;
    }
  }, []);

  const cancelAnims = useCallback(() => {
    const active = animsRef.current;
    animsRef.current = [];
    for (const anim of active) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    if (fallbackAnchorAnimRef.current) {
      try {
        fallbackAnchorAnimRef.current.cancel();
      } catch {
        // ignore
      }
      fallbackAnchorAnimRef.current = null;
    }
  }, []);

  const finalize = useCallback(
    ({ runSettle = true } = {}) => {
      if (doneRef.current) return;
      doneRef.current = true;

      clearTimers();
      removeResizeListener();

      const ctx = handoffContextRef.current;
      const anchor = document.querySelector(ANCHOR_SELECTOR);
      const anchorMark =
        ctx?.anchorMark ?? anchor?.closest(".emblem__mark") ?? null;

      if (fallbackAnchorAnimRef.current) {
        try {
          fallbackAnchorAnimRef.current.cancel();
        } catch {
          // ignore
        }
        fallbackAnchorAnimRef.current = null;
      }

      if (anchorMark) {
        anchorMark.style.opacity = "1";
      }
      if (stageRef.current) {
        stageRef.current.style.visibility = "hidden";
      }

      if (
        runSettle &&
        ctx?.flip &&
        anchorMark &&
        typeof anchorMark.animate === "function"
      ) {
        const peakScale = ctx.fast ? 1.03 : 1.06;
        const settleDur = ctx.fast ? FAST.settle : NORMAL.settle;
        try {
          anchorMark.animate(
            [
              { transform: "scale(1)" },
              { transform: `scale(${peakScale})`, offset: 0.35 },
              { transform: "scale(1)" },
            ],
            {
              duration: settleDur,
              easing: EASE.settle,
              fill: "none",
            },
          );
        } catch {
          // ignore
        }
      }

      markIntroSeen();
      onCompleteRef.current?.();
    },
    [clearTimers, removeResizeListener],
  );

  const beginHandoff = useCallback(
    ({ fast = false } = {}) => {
      if (handoffStartedRef.current || doneRef.current || unmountedRef.current) {
        return;
      }
      handoffStartedRef.current = true;
      clearTimers();
      onHandoffRef.current?.(Boolean(fast));

      // 1. READ block (all layout / style reads before any DOM writes)
      const rootEl = rootRef.current;
      const veilEl = veilRef.current;
      const flightXEl = flightXRef.current;
      const flightYEl = flightYRef.current;
      const dialBEl = dialBRef.current;
      const northEl = northRef.current;
      const wordEl = wordRef.current;
      const hintEl = hintRef.current;

      const emblemSvg = rootEl?.querySelector(".intro__emblem .emblem__svg");
      const src = emblemSvg?.getBoundingClientRect() ?? null;
      const anchor = document.querySelector(ANCHOR_SELECTOR);
      const anchorMark = anchor?.closest(".emblem__mark") ?? null;
      const dst = anchor?.getBoundingClientRect() ?? null;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      const dialBOp = readOpacity(dialBEl);
      const northOp = readOpacity(northEl);
      const wordOp = readOpacity(wordEl);
      const hintOp = readOpacity(hintEl);

      // 2. COMPUTE block
      const flip =
        isRectUsable(src, vw, vh) && isRectUsable(dst, vw, vh)
          ? computeFlip(src, dst)
          : null;
      const cx =
        src && Number.isFinite(src.left) && Number.isFinite(src.width)
          ? src.left + src.width / 2
          : vw / 2;
      const cy =
        src && Number.isFinite(src.top) && Number.isFinite(src.height)
          ? src.top + src.height / 2
          : vh / 2;
      const rEnd = irisEndRadius(cx, cy, vw, vh);
      const T = fast ? FAST : NORMAL;
      const fadeDur = fast ? 100 : 150;
      const useIris = supportsIrisMask();

      handoffContextRef.current = { anchorMark, flip, fast: Boolean(fast), T };

      // 3. WRITE block
      rootEl?.classList.add("intro--handoff");
      setHandoffActive(true);

      const anims = [];

      if (veilEl) {
        veilEl.style.setProperty("--cx", `${cx}px`);
        veilEl.style.setProperty("--cy", `${cy}px`);
        if (useIris) {
          veilEl.classList.add("intro__veil--iris");
          anims.push(
            veilEl.animate([{ "--r": "0px" }, { "--r": `${rEnd}px` }], {
              duration: T.iris,
              delay: T.irisDelay,
              easing: EASE.iris,
              fill: "both",
            }),
          );
        } else {
          anims.push(
            veilEl.animate([{ opacity: 1 }, { opacity: 0 }], {
              duration: fast ? 200 : 300,
              delay: T.irisDelay,
              easing: "linear",
              fill: "forwards",
            }),
          );
        }
      }

      const fadeTargets = [
        [dialBEl, dialBOp],
        [northEl, northOp],
        [wordEl, wordOp],
        [hintEl, hintOp],
      ];
      for (const [el, startOp] of fadeTargets) {
        if (!el) continue;
        if (startOp <= 0.001) {
          el.style.opacity = "0";
          continue;
        }
        anims.push(
          el.animate([{ opacity: startOp }, { opacity: 0 }], {
            duration: fadeDur,
            easing: "linear",
            fill: "forwards",
          }),
        );
      }

      if (flip && flightXEl && flightYEl) {
        const easeX = fast
          ? EASE.heading
          : "cubic-bezier(0.6, 0, 0.2, 1)";
        const easeY = fast
          ? EASE.heading
          : "cubic-bezier(0.35, 0, 0.1, 1)";

        anims.push(
          flightXEl.animate(
            [
              { transform: "translate3d(0px, 0px, 0px)" },
              { transform: `translate3d(${flip.dx}px, 0px, 0px)` },
            ],
            {
              duration: T.flight,
              easing: easeX,
              fill: "forwards",
            },
          ),
        );
        anims.push(
          flightYEl.animate(
            [
              { transform: "translate3d(0px, 0px, 0px) scale(1)" },
              {
                transform: `translate3d(0px, ${flip.dy}px, 0px) scale(${flip.s})`,
              },
            ],
            {
              duration: T.flight,
              easing: easeY,
              fill: "forwards",
            },
          ),
        );
      } else {
        if (flightYEl) {
          anims.push(
            flightYEl.animate(
              [
                { opacity: 1, transform: "scale(1)" },
                { opacity: 0, transform: "scale(0.92)" },
              ],
              {
                duration: 220,
                easing: EASE.heading,
                fill: "forwards",
              },
            ),
          );
        }
        if (anchorMark) {
          const anchorFade = anchorMark.animate(
            [{ opacity: 0 }, { opacity: 1 }],
            {
              duration: 200,
              delay: Math.max(0, T.flight - 200),
              easing: "linear",
              fill: "forwards",
            },
          );
          fallbackAnchorAnimRef.current = anchorFade;
          anims.push(anchorFade);
        }
      }

      animsRef.current = anims;

      const handleResize = () => {
        resizeHandlerRef.current = null;
        for (const anim of animsRef.current) {
          try {
            anim.finish();
          } catch {
            // ignore
          }
        }
      };
      resizeHandlerRef.current = handleResize;
      window.addEventListener("resize", handleResize, { once: true });

      Promise.all(anims.map((a) => a.finished))
        .catch(() => {})
        .finally(() => {
          if (!unmountedRef.current) {
            finalize({ runSettle: true });
          }
        });
    },
    [clearTimers, finalize],
  );

  const handleSkip = useCallback(() => {
    if (doneRef.current || unmountedRef.current) return;

    if (!handoffStartedRef.current) {
      if (skipPendingRef.current) return;
      skipPendingRef.current = true;
      clearTimers();
      rootRef.current?.classList.add("intro--settled");
      setSettled(true);
      rafIdRef.current = window.requestAnimationFrame(() => {
        rafIdRef.current = null;
        if (!unmountedRef.current && !doneRef.current) {
          beginHandoff({ fast: true });
        }
      });
      return;
    }

    for (const anim of animsRef.current) {
      try {
        if (anim.playState !== "running") continue;
        const timing = anim.effect?.getComputedTiming?.();
        const endTime = typeof timing?.endTime === "number" ? timing.endTime : 0;
        const currentTime =
          typeof anim.currentTime === "number" ? anim.currentTime : 0;
        const remaining = Math.max(0, endTime - currentTime);
        if (remaining > 0) {
          const nextRate = skipRate(remaining, 180);
          if (nextRate > anim.playbackRate) {
            anim.updatePlaybackRate(nextRate);
          }
        }
      } catch {
        // ignore
      }
    }
  }, [beginHandoff, clearTimers]);

  // Mount timeline timers, visibility listener, and StrictMode-safe cleanup
  useEffect(() => {
    unmountedRef.current = false;

    if (
      !handoffStartedRef.current &&
      !skipPendingRef.current &&
      !doneRef.current
    ) {
      lockTimerRef.current = window.setTimeout(() => {
        lockTimerRef.current = null;
        if (!unmountedRef.current && !handoffStartedRef.current) {
          rootRef.current?.classList.add("intro--locked");
          setLocked(true);
        }
      }, LOCK_AT_MS);

      handoffTimerRef.current = window.setTimeout(() => {
        handoffTimerRef.current = null;
        if (!unmountedRef.current) {
          beginHandoff({ fast: false });
        }
      }, HANDOFF_AT_MS);
    }

    function handleVisibilityChange() {
      if (document.visibilityState === "hidden") {
        cancelAnims();
        finalize({ runSettle: false });
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      unmountedRef.current = true;
      clearTimers();
      removeResizeListener();
      cancelAnims();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [beginHandoff, cancelAnims, clearTimers, finalize, removeResizeListener]);

  // Keyboard skip listener during playback & handoff
  useEffect(() => {
    function handleKeyDown(event) {
      if (IGNORED_KEYS.has(event.key)) return;
      if (
        event.key === "Escape" ||
        event.key === "Enter" ||
        event.key === " " ||
        event.code === "Space"
      ) {
        event.preventDefault();
      }
      handleSkip();
    }

    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [handleSkip]);

  if (phase === "done") return null;

  function handlePointerDown(event) {
    event.preventDefault();
    handleSkip();
  }

  const rootClasses = [
    "intro",
    locked ? "intro--locked" : "",
    settled ? "intro--settled" : "",
    handoffActive || phase === "handoff" ? "intro--handoff" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      ref={rootRef}
      className={rootClasses}
      style={{
        "--dial-d0": `${d0}px`,
        "--dial-b-start": d0 / E,
      }}
      aria-label="SENTINEL"
      onPointerDown={handlePointerDown}
    >
      <div ref={veilRef} className="intro__veil" aria-hidden="true" />

      <div ref={stageRef} className="intro__stage">
        <div ref={flightXRef} className="intro__flight-x">
          <div ref={flightYRef} className="intro__flight-y">
            <IntroDial
              d0={d0}
              dialARef={dialARef}
              dialBRef={dialBRef}
              northRef={northRef}
            />
            <Emblem
              variant="mark"
              size={E}
              className="intro__emblem"
              animated={false}
            />
          </div>
        </div>

        <p ref={wordRef} className="intro__word" aria-hidden="true">
          SENTINEL
        </p>
      </div>

      <p ref={hintRef} className="intro__hint" aria-hidden="true">
        {t("intro.skip")}
      </p>
    </div>
  );
}
