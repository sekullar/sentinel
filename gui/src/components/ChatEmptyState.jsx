import { memo, useId, useMemo } from "react";
import { useT } from "../i18n/index.jsx";
import { getGreetingPeriod } from "../lib/chatHelpers.js";
import { CANE_PATH_DEFAULT, CANE_TIP_DEFAULT } from "./Emblem.jsx";
import { CARDINAL_TICK_GEOM, MINOR_TICK_GEOM } from "./intro/introTimeline.js";

const SUGGESTION_KEYS = [
  "chat.suggestion1",
  "chat.suggestion2",
  "chat.suggestion3",
];

function ChatEmptyState({ onSelectSuggestion }) {
  const t = useT();
  const uid = useId().replace(/:/g, "");
  const gradCane = `${uid}-empty-cane`;
  const gradTip = `${uid}-empty-tip`;

  const greetingPeriod = useMemo(() => getGreetingPeriod(), []);
  const greeting = t(`chat.greetings.${greetingPeriod}`);

  return (
    <div className="chat-empty">
      <div className="chat-empty__dial-wrap" aria-hidden="true">
        <svg
          className="chat-empty__dial"
          width="132"
          height="132"
          viewBox="0 0 64 64"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient
              id={gradCane}
              x1="32"
              y1="10"
              x2="32"
              y2="54"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="var(--accent, #58aef2)" />
              <stop offset="100%" stopColor="var(--emblem-cyan, #38d2ff)" />
            </linearGradient>
            <radialGradient id={gradTip} cx="38%" cy="34%" r="68%">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="45%" stopColor="var(--emblem-cyan, #38d2ff)" />
              <stop offset="100%" stopColor="var(--accent, #58aef2)" />
            </radialGradient>
          </defs>

          {/* Quiet static dial reusing IntroDial 60-tick geometry */}
          <circle
            className="chat-empty__ring"
            cx="32"
            cy="32"
            r="26"
            stroke="currentColor"
            strokeWidth="0.9"
            strokeOpacity="0.16"
          />

          <g className="chat-empty__minors">
            {MINOR_TICK_GEOM.map((tick) => (
              <line
                key={tick.k}
                x1={tick.x1}
                y1={tick.y1}
                x2={tick.x2}
                y2={tick.y2}
                stroke="currentColor"
                strokeWidth="0.65"
                strokeOpacity="0.24"
                strokeLinecap="round"
              />
            ))}
          </g>

          <g className="chat-empty__cardinals">
            {CARDINAL_TICK_GEOM.map((tick) => {
              const isSouth = tick.k === 30;
              return (
                <line
                  key={tick.k}
                  className={isSouth ? "chat-empty__south-tick" : undefined}
                  x1={tick.x1}
                  y1={tick.y1}
                  x2={tick.x2}
                  y2={tick.y2}
                  stroke={isSouth ? "var(--accent, #58aef2)" : "currentColor"}
                  strokeWidth={isSouth ? "1.35" : "1.05"}
                  strokeOpacity={isSouth ? "0.78" : "0.38"}
                  strokeLinecap="round"
                />
              );
            })}
          </g>

          {/* Reused Emblem cane silhouette: turns once (900ms) toward the input box and stops */}
          <g className="chat-empty__needle">
            <path
              d={CANE_PATH_DEFAULT}
              stroke={`url(#${gradCane})`}
              strokeWidth="3.6"
              strokeOpacity="0.72"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle
              cx={CANE_TIP_DEFAULT.x}
              cy={CANE_TIP_DEFAULT.y}
              r="2.8"
              fill={`url(#${gradTip})`}
            />
          </g>
        </svg>
      </div>

      <h2 className="chat-empty__greeting">{greeting}</h2>
      <p className="chat-empty__subtitle">{t("chat.emptySubtitle")}</p>

      <div className="chat-suggestions" role="group" aria-label={greeting}>
        {SUGGESTION_KEYS.map((key, index) => {
          const text = t(key);
          return (
            <button
              key={key}
              type="button"
              className="chat-suggestion"
              style={{ "--si": index }}
              onClick={() => onSelectSuggestion?.(text)}
            >
              <span className="chat-suggestion__text">{text}</span>
              <svg
                className="chat-suggestion__arrow"
                width="13"
                height="13"
                viewBox="0 0 16 16"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M4.5 11.5L11.5 4.5M11.5 4.5H6M11.5 4.5V10"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export default memo(ChatEmptyState);
