import { memo } from "react";
import { CARDINAL_TICK_GEOM, E, MINOR_TICK_GEOM } from "./introTimeline.js";

function IntroDial({ d0, dialARef, dialBRef, northRef }) {
  return (
    <>
      <svg
        ref={dialARef}
        className="intro__dial intro__dial--a"
        width={d0}
        height={d0}
        viewBox="0 0 64 64"
        fill="none"
        aria-hidden="true"
      >
        <circle
          className="intro__dial-a-ring"
          cx="32"
          cy="32"
          r="26"
          stroke="currentColor"
          strokeWidth="1"
          strokeOpacity="0.12"
          vectorEffect="non-scaling-stroke"
        />
        <g className="intro__dial-a-minors">
          {MINOR_TICK_GEOM.map((t) => (
            <line
              key={t.k}
              x1={t.x1}
              y1={t.y1}
              x2={t.x2}
              y2={t.y2}
              stroke="currentColor"
              strokeWidth="1"
              strokeOpacity="0.3"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </g>
        <g className="intro__dial-a-cardinals">
          {CARDINAL_TICK_GEOM.map((t) => (
            <line
              key={t.k}
              x1={t.x1}
              y1={t.y1}
              x2={t.x2}
              y2={t.y2}
              stroke="currentColor"
              strokeWidth="1.5"
              strokeOpacity="0.55"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </g>
      </svg>

      <svg
        ref={dialBRef}
        className="intro__dial intro__dial--b"
        width={E}
        height={E}
        viewBox="0 0 64 64"
        fill="none"
        aria-hidden="true"
      >
        <g className="intro__dial-b-minors">
          {MINOR_TICK_GEOM.map((t) => (
            <line
              key={t.k}
              className="intro__minor"
              style={{ "--d": `${t.delay}ms` }}
              x1={t.x1}
              y1={t.y1}
              x2={t.x2}
              y2={t.y2}
              stroke="currentColor"
              strokeWidth="0.5"
              strokeLinecap="round"
            />
          ))}
        </g>

        <circle
          className="intro__ring-flash"
          cx="32"
          cy="32"
          r="26"
          stroke="#58aef2"
          strokeWidth="1.25"
        />

        <line
          ref={northRef}
          className="intro__north"
          x1="32"
          y1="3.6"
          x2="32"
          y2="8.2"
          stroke="#58aef2"
          strokeWidth="1.45"
          strokeLinecap="round"
        />
      </svg>
    </>
  );
}

export default memo(IntroDial);
