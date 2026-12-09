import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { useExitPhase } from "../hooks/useExitPhase.js";

const UNSAVED_EXIT_MS = 180;

export const RailAccordionContext = createContext(null);

/**
 * Resolves open/toggle state from RailDrawer's persisted accordion context,
 * or falls back to local state if a card is rendered standalone.
 */
export function useRailCardState(cardId, defaultOpen = false) {
  const ctx = useContext(RailAccordionContext);
  const [localOpen, setLocalOpen] = useState(defaultOpen);

  if (ctx && cardId) {
    return [
      Boolean(ctx.cards[cardId]),
      () => ctx.toggleCard(cardId),
    ];
  }
  return [localOpen, () => setLocalOpen((prev) => !prev)];
}

export default function RailCard({
  cardId,
  index = 0,
  icon,
  title,
  summary = "",
  unsaved = false,
  unsavedLabel = "",
  tone = "neutral", // "ok" | "warn" | "err" | "accent" | "neutral"
  open: controlledOpen,
  onToggle: controlledToggle,
  defaultOpen = false,
  lazy = false,
  className = "",
  children,
}) {
  const [ctxOpen, ctxToggle] = useRailCardState(cardId, defaultOpen);
  const isOpen =
    typeof controlledOpen === "boolean" ? controlledOpen : ctxOpen;
  const handleToggle = controlledToggle || ctxToggle;

  const [everOpened, setEverOpened] = useState(isOpen);
  useEffect(() => {
    if (isOpen && !everOpened) {
      setEverOpened(true);
    }
  }, [isOpen, everOpened]);

  const showUnsaved = Boolean(unsaved && unsavedLabel);
  const lastUnsavedLabelRef = useRef(unsavedLabel);
  if (showUnsaved) {
    lastUnsavedLabelRef.current = unsavedLabel;
  }
  const unsavedExit = useExitPhase(showUnsaved, UNSAVED_EXIT_MS);
  const renderUnsaved = showUnsaved || unsavedExit.mounted;
  const unsavedExiting = !showUnsaved && unsavedExit.mounted;

  const shouldRenderBody = !lazy || isOpen || everOpened;

  const uid = useId();
  const headerId = `${uid}-hdr`;
  const bodyId = `${uid}-body`;

  return (
    <section
      className={`rail-card rail-card--${tone}${isOpen ? " rail-card--open" : ""}${className ? ` ${className}` : ""}`}
      style={{ "--card-index": index }}
      aria-labelledby={headerId}
    >
      <button
        type="button"
        id={headerId}
        className="rail-card__header"
        aria-expanded={isOpen}
        aria-controls={bodyId}
        onClick={handleToggle}
      >
        {icon && (
          <span className="rail-card__icon" aria-hidden="true">
            {icon}
          </span>
        )}

        <span className="rail-card__heading">
          <span className="rail-card__title-row">
            <span className="rail-card__title">{title}</span>
            <span className="rail-card__motif" aria-hidden="true">
              <span className="rail-card__motif-line" />
            </span>
          </span>
          {(summary || renderUnsaved) && (
            <span className="rail-card__summary-row">
              {summary && (
                <span className="rail-card__summary" title={summary}>
                  {summary}
                </span>
              )}
              {renderUnsaved && (
                <span
                  className={`rail-card__unsaved${unsavedExiting ? " rail-card__unsaved--exiting" : ""}`}
                  aria-hidden={unsavedExiting || undefined}
                >
                  {showUnsaved ? unsavedLabel : lastUnsavedLabelRef.current}
                </span>
              )}
            </span>
          )}
        </span>

        <svg
          className="rail-card__chevron"
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4 2.25L8 6L4 9.75"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      <div
        id={bodyId}
        className={`rail-card__collapse${isOpen ? " rail-card__collapse--open" : ""}`}
        role="region"
        aria-labelledby={headerId}
        aria-hidden={!isOpen || undefined}
        inert={!isOpen}
      >
        <div className="rail-card__collapse-inner">
          <div className="rail-card__body">
            {shouldRenderBody ? children : null}
          </div>
        </div>
      </div>
    </section>
  );
}
