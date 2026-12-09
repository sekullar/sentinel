import { useEffect, useRef } from "react";
import { useT } from "../i18n/index.jsx";

export default function ImageLightbox({ src, onClose }) {
  const t = useT();
  const closeBtnRef = useRef(null);

  useEffect(() => {
    if (!src) return;

    const prevFocus = document.activeElement;
    closeBtnRef.current?.focus();

    function handleKeyDown(event) {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    }

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      if (prevFocus && typeof prevFocus.focus === "function") {
        prevFocus.focus();
      }
    };
  }, [src, onClose]);

  if (!src) return null;

  return (
    <div
      className="chat-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.openImage")}
      onClick={onClose}
    >
      <img
        className="chat-lightbox__img"
        src={src}
        alt=""
        onClick={(event) => event.stopPropagation()}
      />
      <div
        className="chat-lightbox__actions"
        onClick={(event) => event.stopPropagation()}
      >
        <a className="chat-lightbox-save" href={src} download>
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M8 2.5V10.5M8 10.5L4.75 7.25M8 10.5L11.25 7.25M2.75 13H13.25"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>{t("chat.saveImage")}</span>
        </a>
        <button
          ref={closeBtnRef}
          type="button"
          className="chat-lightbox-close"
          onClick={onClose}
          aria-label={t("chat.closeImage")}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
          <span>{t("chat.closeImage")}</span>
        </button>
      </div>
    </div>
  );
}
