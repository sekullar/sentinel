import { memo, useId } from "react";

// S-cane silhouette tilted 15deg clockwise inside the 64x64 compass viewBox.
// First glance: curved walking/white cane with glowing sensing tip.
// Second glance: flowing "S" formed by the crook, counter-curve, and shaft.
export const CANE_PATH_DEFAULT =
  "M 42.4 19.46 C 44.6 12.81, 30.46 8.4, 28.05 15.83 C 26.26 21.35, 37.92 26.13, 35.57 33.37 C 33.72 39.09, 28.57 45.57, 24.16 51.23";

export const CANE_TIP_DEFAULT = Object.freeze({ x: 24.16, y: 51.23 });

// Compact (<24px) variant omits the compass ring and expands the cane slightly for 16px legibility.
const CANE_PATH_COMPACT =
  "M 43.96 17.58 C 46.49 9.93, 30.22 4.86, 27.46 13.4 C 25.4 19.75, 38.81 25.25, 36.1 33.58 C 33.98 40.15, 28.06 47.61, 22.98 54.11";

function Emblem({
  size = 32,
  animated = false,
  variant = "mark",
  label = "SENTINEL",
  as: HeadingTag = "span",
  className = "",
}) {
  const uid = useId().replace(/:/g, "");
  const gradCane = `${uid}-bc`;
  const gradTipGlow = `${uid}-tg`;
  const gradTipCore = `${uid}-tc`;

  const numericSize = typeof size === "number" ? size : parseFloat(size);
  const isCompact = Number.isFinite(numericSize) && numericSize < 24;
  const dimension = typeof size === "number" ? `${size}px` : size;

  const canePath = isCompact ? CANE_PATH_COMPACT : CANE_PATH_DEFAULT;
  const tipX = isCompact ? 22.98 : 24.16;
  const tipY = isCompact ? 54.11 : 51.23;

  // JS toUpperCase() is locale-independent, avoiding Turkish dotted "İ" under lang="tr".
  const wordmarkText =
    typeof label === "string" && label.trim()
      ? label.trim().toUpperCase()
      : "SENTINEL";

  const markSvg = (
    <svg
      className="emblem__svg"
      width={dimension}
      height={dimension}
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
          <stop offset="0%" stopColor="var(--accent, #4f9dde)" />
          <stop offset="100%" stopColor="var(--emblem-cyan, #38d2ff)" />
        </linearGradient>
        <radialGradient id={gradTipGlow} cx="50%" cy="50%" r="50%">
          <stop
            offset="0%"
            stopColor="var(--emblem-cyan, #38d2ff)"
            stopOpacity="0.56"
          />
          <stop
            offset="44%"
            stopColor="var(--accent, #4f9dde)"
            stopOpacity="0.22"
          />
          <stop
            offset="78%"
            stopColor="var(--accent, #4f9dde)"
            stopOpacity="0.05"
          />
          <stop
            offset="100%"
            stopColor="var(--accent, #4f9dde)"
            stopOpacity="0"
          />
        </radialGradient>
        <radialGradient id={gradTipCore} cx="38%" cy="34%" r="68%">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="36%" stopColor="#9beeff" />
          <stop offset="74%" stopColor="var(--emblem-cyan, #38d2ff)" />
          <stop offset="100%" stopColor="var(--accent, #4f9dde)" />
        </radialGradient>
      </defs>

      {/* Low-opacity compass ring with 4 cardinal ticks (omitted below 24px) */}
      {!isCompact && (
        <g className="emblem__compass">
          <circle
            className="emblem__compass-ring"
            cx="32"
            cy="32"
            r="26"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeOpacity="0.22"
          />
          <g className="emblem__compass-ticks">
            <line
              x1="32"
              y1="3.6"
              x2="32"
              y2="8.2"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeOpacity="0.42"
            />
            <line
              x1="32"
              y1="55.8"
              x2="32"
              y2="60.4"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeOpacity="0.42"
            />
            <line
              x1="3.6"
              y1="32"
              x2="8.2"
              y2="32"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeOpacity="0.42"
            />
            <line
              x1="55.8"
              y1="32"
              x2="60.4"
              y2="32"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeOpacity="0.42"
            />
          </g>
        </g>
      )}

      {/* Tilted S-cane needle + sensing tip light (rotates around 32,32 on wake turn) */}
      <g className="emblem__needle">
        <g className="emblem__sway">
          <g className="emblem__cane">
            <path
              className="emblem__cane-path"
              d={canePath}
              stroke={`url(#${gradCane})`}
              strokeWidth={isCompact ? 5.6 : 4.8}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>

          <g className="emblem__tip-group">
            {!isCompact && (
              <>
                <g className="emblem__waves">
                  <circle
                    className="emblem__wave emblem__wave--1"
                    cx={tipX}
                    cy={tipY}
                    r="3.8"
                    stroke="var(--emblem-cyan, #38d2ff)"
                    strokeWidth="0.95"
                  />
                  <circle
                    className="emblem__wave emblem__wave--2"
                    cx={tipX}
                    cy={tipY}
                    r="3.8"
                    stroke="var(--emblem-cyan, #38d2ff)"
                    strokeWidth="0.85"
                  />
                </g>
                <circle
                  className="emblem__wake-wave"
                  cx={tipX}
                  cy={tipY}
                  r="4.8"
                  stroke="var(--emblem-cyan, #38d2ff)"
                  strokeWidth="1.25"
                />
              </>
            )}

            <g className="emblem__tip-breath">
              <circle
                className="emblem__tip-glow"
                cx={tipX}
                cy={tipY}
                r={isCompact ? 9.5 : 12.2}
                fill={`url(#${gradTipGlow})`}
              />
              <g className="emblem__tip-core">
                <circle
                  cx={tipX}
                  cy={tipY}
                  r={isCompact ? 3.8 : 3.35}
                  fill={`url(#${gradTipCore})`}
                />
                <circle
                  className="emblem__tip-spark"
                  cx={tipX - 0.85}
                  cy={tipY - 0.85}
                  r={isCompact ? 1.25 : 1.1}
                  fill="#ffffff"
                />
              </g>
            </g>
          </g>
        </g>
      </g>
    </svg>
  );

  const rootClass = `emblem emblem--${variant}${animated ? " emblem--animated" : ""}${isCompact ? " emblem--compact" : ""}${className ? ` ${className}` : ""}`;

  if (variant === "lockup") {
    return (
      <span className={rootClass}>
        <span className="emblem__mark" aria-hidden="true">
          {markSvg}
        </span>
        <HeadingTag className="emblem__wordmark">{wordmarkText}</HeadingTag>
      </span>
    );
  }

  return (
    <span className={rootClass} aria-hidden="true">
      {markSvg}
    </span>
  );
}

export default memo(Emblem);
