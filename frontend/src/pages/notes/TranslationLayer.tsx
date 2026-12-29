// English to Traditional Chinese, in place: Ctrl/⌘-hover a word in reading
// view for a tooltip (useHoverTranslation), or "Translate to Traditional
// Chinese" in any right-click menu for a popup (useTranslationPopup, mounted
// once by the app shell).

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { Icon } from "../../icons";
import { copyText } from "../../toast";
import { clamp } from "./paths";
import { normalizeTranslationText, wordAtPoint, type TranslationBubble } from "./translation";

const cache = new Map<string, string>();

async function translateText(text: string) {
  const cached = cache.get(text);
  if (cached) return cached;
  const { translation } = await api.translateNoteText({ text });
  cache.set(text, translation);
  return translation;
}

function useEscape(onEscape: () => void) {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => event.key === "Escape" && latest.current();
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

export function useHoverTranslation() {
  const timer = useRef<number | null>(null);
  const request = useRef(0);
  const [tooltip, setTooltip] = useState<TranslationBubble | null>(null);

  const clearHover = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    request.current += 1;
    setTooltip(null);
  }, []);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);
  useEscape(clearHover);

  const onHover = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (!(event.ctrlKey || event.metaKey)) {
        clearHover();
        return;
      }
      const word = wordAtPoint(event, event.currentTarget);
      if (!word) {
        clearHover();
        return;
      }
      const x = clamp(event.clientX + 14, 8, window.innerWidth - 328);
      const y = clamp(event.clientY + 18, 8, window.innerHeight - 170);
      if (tooltip?.text === word && tooltip.status !== "error") {
        setTooltip((current) => (current ? { ...current, x, y } : current));
        return;
      }
      if (timer.current !== null) window.clearTimeout(timer.current);
      const requestId = ++request.current;
      const cached = cache.get(word);
      if (cached) {
        setTooltip({ text: word, translation: cached, status: "ready", x, y });
        return;
      }
      setTooltip({ text: word, translation: null, status: "loading", x, y });
      const finish = (result: Pick<TranslationBubble, "translation" | "status" | "error">) => {
        if (request.current === requestId) setTooltip({ text: word, x, y, ...result });
      };
      timer.current = window.setTimeout(() => {
        void translateText(word)
          .then((translation) => finish({ translation, status: "ready" }))
          .catch((error) => finish({ translation: null, status: "error", error: (error as Error).message }));
      }, 250);
    },
    [clearHover, tooltip],
  );

  return { tooltip, onHover, clearHover };
}

export type HoverTranslation = ReturnType<typeof useHoverTranslation>;

export function TranslationTooltip({ tooltip }: { tooltip: TranslationBubble | null }) {
  if (!tooltip) return null;
  return (
    <div className={`translation-tooltip ${tooltip.status}`} style={{ left: tooltip.x, top: tooltip.y }}>
      <div className="translation-source">{tooltip.text}</div>
      <div className="translation-result">
        {tooltip.status === "loading"
          ? "Translating..."
          : tooltip.status === "error"
            ? tooltip.error
            : tooltip.translation}
      </div>
    </div>
  );
}

export function useTranslationPopup() {
  const request = useRef(0);
  const [popup, setPopup] = useState<TranslationBubble | null>(null);

  const close = useCallback(() => {
    request.current += 1;
    setPopup(null);
  }, []);
  useEscape(close);

  /** Translate `rawText` and show it next to the point (x, y). */
  const translate = useCallback((rawText: string, atX: number, atY: number) => {
    const text = normalizeTranslationText(rawText);
    const x = clamp(atX, 8, window.innerWidth - 390);
    const y = clamp(atY, 8, window.innerHeight - 340);
    const cached = cache.get(text);
    const requestId = ++request.current;
    setPopup({ text, translation: cached ?? null, status: cached ? "ready" : "loading", x, y });
    if (cached) return;
    const finish = (result: Pick<TranslationBubble, "translation" | "status" | "error">) => {
      if (request.current === requestId) setPopup({ text, x, y, ...result });
    };
    void translateText(text)
      .then((translation) => finish({ translation, status: "ready" }))
      .catch((error) => finish({ translation: null, status: "error", error: (error as Error).message }));
  }, []);

  return { popup, translate, close };
}

export function TranslationPopup({
  popup,
  onClose,
}: {
  popup: TranslationBubble | null;
  onClose: () => void;
}) {
  if (!popup) return null;
  return (
    <>
      <div className="menu-backdrop translation-popup-backdrop" onClick={onClose} />
      <div className={`translation-popup ${popup.status}`} style={{ left: popup.x, top: popup.y }}>
        <div className="translation-popup-header">
          <div>
            <div className="small muted">English to Traditional Chinese</div>
            <strong>Translation</strong>
          </div>
          <button className="icon-btn" title="Close" onClick={onClose}>×</button>
        </div>
        <div className="translation-popup-section">
          <div className="small muted">Original</div>
          <div className="translation-original">{popup.text}</div>
        </div>
        <div className="translation-popup-section">
          <div className="small muted">Traditional Chinese</div>
          <div className="translation-output">
            {popup.status === "loading"
              ? "Translating..."
              : popup.status === "error"
                ? popup.error
                : popup.translation}
          </div>
        </div>
        <div className="translation-popup-actions">
          <button
            disabled={!popup.translation}
            onClick={() => void copyText(popup.translation ?? "", "Translation copied")}
          >
            <Icon name="copy" size={14} /> Copy
          </button>
        </div>
      </div>
    </>
  );
}
