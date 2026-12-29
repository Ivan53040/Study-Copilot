// What the right-click menus offer. AppActions are the things any page can ask
// the app shell to do (open a note, put text in the chat box, start a quiz…);
// the builders below turn a selection, a link, a file or a study topic into
// menu items, so the same thing has the same menu wherever it shows up.

import { createContext, useContext } from "react";
import { api } from "./api";
import type { MenuAction, MenuItems } from "./contextMenu";
import { openExternalUrl } from "./openExternal";
import { basename, isTextNote, stripExt } from "./pages/notes/paths";
import { isTranslatableText } from "./pages/notes/translation";
import { copyText, report } from "./toast";

export interface QuizRequest {
  topic: string;
  course: string | null;
  documentIds?: number[];
  origin?: string;
}

/** Missing ones aren't available in this window (e.g. a note in its own window). */
export interface AppActions {
  vaultRoot: string | null;
  openNote?: (path: string) => void;
  /** Put text in the chat box: the open chat, or the panel next to other pages. */
  ask?: (text: string) => void;
  /** Look something up on the Source search page. */
  search?: (query: string) => void;
  quiz?: (request: QuizRequest) => void;
  /** Show a Traditional Chinese translation next to (x, y). */
  translate?: (text: string, x: number, y: number) => void;
}

const AppActionsContext = createContext<AppActions>({ vaultRoot: null });
export const AppActionsProvider = AppActionsContext.Provider;
export const useAppActions = () => useContext(AppActionsContext);

// --- Text ---------------------------------------------------------------------

const shorten = (text: string, max = 24) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

/** Text quoted above an empty line, ready for a question about it. */
export const quoted = (text: string) => `${text.trim().replace(/^/gm, "> ")}\n\n`;

/** The selected text, if this right-click was on it. */
export function selectionAt(event: React.MouseEvent): string {
  const selection = window.getSelection();
  const text = selection?.toString().trim() ?? "";
  if (!selection || !text || !selection.rangeCount) return "";
  // The keyboard's menu key acts on the selection wherever the focus is.
  if (event.button !== 2 && !event.ctrlKey) return text;
  const { clientX: x, clientY: y } = event;
  const hit = [...selection.getRangeAt(0).getClientRects()].some(
    (rect) => x >= rect.left - 2 && x <= rect.right + 2 && y >= rect.top - 2 && y <= rect.bottom + 2,
  );
  return hit ? text : "";
}

/** Things to do with a piece of text besides copying it. */
export function textItems(text: string, event: React.MouseEvent, app: AppActions): MenuItems {
  const { clientX, clientY } = event;
  const { ask, search, quiz, translate } = app;
  const phrase = text.replace(/\s+/g, " ").trim();
  const isPhrase = phrase.length <= 200;
  return [
    translate && isTranslatableText(text) && {
      label: "Translate to Traditional Chinese",
      icon: "languages",
      run: () => translate(text, clientX, clientY),
    },
    ask && { label: "Ask in chat", icon: "message-circle", run: () => ask(quoted(text)) },
    search && isPhrase && {
      label: `Search sources for “${shorten(phrase)}”`,
      icon: "search",
      run: () => search(phrase),
    },
    quiz && isPhrase && {
      label: "Quiz me on this",
      icon: "graduation-cap",
      run: () => quiz({ topic: phrase, course: null, origin: `Quiz on “${phrase}”.` }),
    },
  ];
}

export const webLinkItems = (url: string): MenuItems => [
  { label: "Open link", icon: "external-link", run: () => report(openExternalUrl(url)) },
  { label: "Copy link address", icon: "copy", run: () => void copyText(url, "Link copied") },
];

/**
 * Items for whatever is under the pointer in any page: selected text, a web
 * link, a code block or a formula. `only` means it is specific enough to stand
 * on its own (no need for the page's own items below it).
 */
export function contentItems(event: React.MouseEvent, app: AppActions): { items: MenuItems; only: boolean } {
  const target = event.target as Element;
  const text = selectionAt(event);
  const href = target.closest<HTMLAnchorElement>("a[href]")?.href ?? "";
  const url = /^(https?|mailto):/i.test(href) && !href.startsWith(`${window.location.origin}/`) ? href : "";
  const code = target.closest(".md pre")?.textContent;
  const formula = target.closest(".katex")?.querySelector('annotation[encoding="application/x-tex"]')?.textContent;
  return {
    only: Boolean(text || url),
    items: [
      text && { label: "Copy", icon: "copy", run: () => void copyText(text) },
      ...(text ? textItems(text, event, app) : []),
      "-",
      ...(url ? webLinkItems(url) : []),
      code && { label: "Copy code", icon: "code", run: () => void copyText(code.trimEnd(), "Code copied") },
      formula && {
        label: "Copy formula as LaTeX",
        icon: "copy",
        run: () => void copyText(formula, "Formula copied"),
      },
    ],
  };
}

// --- Files --------------------------------------------------------------------

export function toVaultRelative(path: string, vaultRoot?: string | null): string | null {
  if (!vaultRoot) return null;
  const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
  const root = norm(vaultRoot);
  const full = norm(path);
  if (full.toLowerCase().startsWith(root.toLowerCase() + "/")) return full.slice(root.length + 1);
  return null;
}

/** `[[Note]]` for notes; other files need their folder and extension. */
export const wikilink = (path: string) => `[[${isTextNote(path) ? stripExt(basename(path)) : path}]]`;

/** `link` is null for files outside the vault, which can't be linked to. */
export const copyPathItems = (path: string, link: string | null = wikilink(path)): MenuItems => [
  link && { label: "Copy link", icon: "graph", run: () => void copyText(link, "Link copied") },
  { label: "Copy path", icon: "copy", run: () => void copyText(path, "Path copied") },
];

export const revealItem = (path: string): MenuAction => ({
  label: "Show in system explorer",
  icon: "reveal",
  run: () => report(api.vaultReveal(path)),
});

export const systemItems = (path: string): MenuItems => [
  { label: "Open in default app", icon: "external-link", run: () => report(api.vaultOpenExternal(path)) },
  revealItem(path),
];

/** A note or source file listed anywhere outside the notes workspace. */
export function fileItems(path: string, app: AppActions): MenuItems {
  const absolute = /^([a-z]:[\\/]|[\\/])/i.test(path);
  const inVault = absolute ? toVaultRelative(path, app.vaultRoot) : path;
  const { openNote } = app;
  return [
    openNote && inVault && isTextNote(inVault) && {
      label: "Open in Notes",
      icon: "file-text",
      run: () => openNote(inVault),
    },
    ...systemItems(path),
    "-",
    ...copyPathItems(inVault ?? path, inVault && wikilink(inVault)),
  ];
}

// --- Study topics ---------------------------------------------------------------

/** A concept on Today, Plan, Progress or Past papers. */
export function topicItems(topic: { name: string; course: string | null }, app: AppActions): MenuItems {
  const { name, course } = topic;
  const { ask, search, quiz } = app;
  const origin = `Quiz on “${name}”${course ? ` · ${course}` : ""}.`;
  return [
    quiz && { label: "Quiz me", icon: "graduation-cap", run: () => quiz({ topic: name, course, origin }) },
    ask && { label: "Explain in chat", icon: "message-circle", run: () => ask(explainPrompt(topic)) },
    search && { label: "Search sources", icon: "search", run: () => search(name) },
    "-",
    { label: "Copy", icon: "copy", run: () => void copyText(name) },
  ];
}

export const explainPrompt = ({ name, course }: { name: string; course: string | null }) =>
  `Explain ${name}${course ? ` (${course})` : ""} and what I should know for the exam.`;
