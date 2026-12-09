import { Fragment, memo, useMemo } from "react";
import { useT } from "../i18n/index.jsx";
import {
  normalizeChatRole,
  parseInlineTokens,
  parseMessageBlocks,
} from "../lib/chatHelpers.js";

const MAX_STAGGER_INDEX = 12;

function renderInline(text) {
  const tokens = parseInlineTokens(text);
  if (tokens.length === 0) return text;

  return tokens.map((tok, index) => {
    switch (tok.type) {
      case "code":
        return (
          <code key={index} className="chat-inline-code">
            {tok.value}
          </code>
        );
      case "strong":
        return <strong key={index}>{tok.value}</strong>;
      case "em":
        return <em key={index}>{tok.value}</em>;
      default:
        return <Fragment key={index}>{tok.value}</Fragment>;
    }
  });
}

function renderAssistantBlock(block, index, animate) {
  const style = animate
    ? { "--bi": Math.min(index, MAX_STAGGER_INDEX) }
    : undefined;
  const blockClass = animate ? "chat-msg__block chat-msg__block--enter" : "chat-msg__block";

  if (block.type === "code") {
    return (
      <div key={index} className={`chat-code ${blockClass}`} style={style}>
        {block.lang && (
          <div className="chat-code__header">
            <span className="chat-code__lang">{block.lang}</span>
          </div>
        )}
        <pre className="chat-code__pre">
          <code>{block.content}</code>
        </pre>
      </div>
    );
  }

  if (block.type === "heading") {
    return (
      <p
        key={index}
        className={`chat-msg__heading chat-msg__heading--${block.level} ${blockClass}`}
        style={style}
      >
        {renderInline(block.content)}
      </p>
    );
  }

  if (block.type === "list") {
    const ListTag = block.ordered ? "ol" : "ul";
    return (
      <ListTag key={index} className={`chat-msg__list ${blockClass}`} style={style}>
        {block.items.map((item, itemIdx) => (
          <li key={itemIdx} className="chat-msg__list-item">
            {renderInline(item)}
          </li>
        ))}
      </ListTag>
    );
  }

  return (
    <p key={index} className={`chat-msg__para ${blockClass}`} style={style}>
      {renderInline(block.content)}
    </p>
  );
}

const ChatBubble = memo(function ChatBubble({
  message,
  animate = false,
  position = "only",
  onOpenImage,
  onImageLoad,
}) {
  const t = useT();
  const role = normalizeChatRole(message.role);
  const images = Array.isArray(message.images) ? message.images : null;
  const hasImages = Boolean(images && images.length > 0);
  const openLabel = t("chat.openImage");

  const blocks = useMemo(
    () => (role === "assistant" && message.text ? parseMessageBlocks(message.text) : []),
    [role, message.text],
  );

  const rootClass = `chat-msg chat-msg--${role} chat-msg--pos-${position}${
    animate ? " chat-msg--enter" : ""
  }`;

  if (role === "user") {
    return (
      <article className={rootClass}>
        {message.text && <p className="chat-msg__user-text">{message.text}</p>}

        {hasImages && (
          <div className="chat-images">
            {images.map((src, index) => (
              <button
                key={`${src}-${index}`}
                type="button"
                className="chat-image"
                onClick={() => onOpenImage(src)}
                title={openLabel}
                aria-label={openLabel}
              >
                <img
                  src={src}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  onLoad={onImageLoad}
                />
              </button>
            ))}
          </div>
        )}
      </article>
    );
  }

  return (
    <article className={rootClass}>
      <span className="chat-meridian" aria-hidden="true" />
      <div className="chat-msg__body">
        {blocks.map((block, index) => renderAssistantBlock(block, index, animate))}

        {hasImages && (
          <div
            className={`chat-images ${animate ? "chat-msg__block chat-msg__block--enter" : "chat-msg__block"}`}
            style={
              animate
                ? { "--bi": Math.min(blocks.length, MAX_STAGGER_INDEX) }
                : undefined
            }
          >
            {images.map((src, index) => (
              <button
                key={`${src}-${index}`}
                type="button"
                className="chat-image"
                onClick={() => onOpenImage(src)}
                title={openLabel}
                aria-label={openLabel}
              >
                <img
                  src={src}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  onLoad={onImageLoad}
                />
              </button>
            ))}
          </div>
        )}
      </div>
    </article>
  );
});

export default ChatBubble;
