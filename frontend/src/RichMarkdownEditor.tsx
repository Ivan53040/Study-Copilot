import { useEffect, useMemo, useRef, useState } from "react";
import { marked } from "marked";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import katex from "katex";
import "katex/dist/katex.min.css";
import { openContextMenu, type MenuItems } from "./contextMenu";
import { textItems, useAppActions } from "./menus";
import { copyText, showToast } from "./toast";

interface RichMarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  onSave: (value: string) => void | Promise<void>;
  onOpenInternal: (target: string) => void;
  onOpenExternal: (url: string) => void;
  linkTargets?: string[];
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

marked.use({
  extensions: [
    {
      name: "wikilink",
      level: "inline",
      start: (source) => source.indexOf("[["),
      tokenizer(source) {
        const match = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/.exec(source);
        if (!match) return;
        return {
          type: "wikilink",
          raw: match[0],
          target: match[1].trim(),
          label: (match[2] || match[1]).trim(),
        };
      },
      renderer(token) {
        const value = token as unknown as { target: string; label: string };
        return `<span class="rich-wikilink" data-wikilink="${escapeHtml(value.target)}">${escapeHtml(value.label)}</span>`;
      },
    },
    {
      name: "highlight",
      level: "inline",
      start: (source) => source.indexOf("=="),
      tokenizer(source) {
        const match = /^==([^=\n]+)==/.exec(source);
        if (!match) return;
        return { type: "highlight", raw: match[0], text: match[1] };
      },
      renderer(token) {
        const value = token as unknown as { text: string };
        return `<mark>${escapeHtml(value.text)}</mark>`;
      },
    },
  ],
});

// Math: ```latex / ```math / ```tex blocks, $$...$$, \[...\], $...$ and \(...\)
// show as KaTeX formulas. Each one is a locked (non-editable) element that
// keeps its exact markdown source, so saving writes the formula back unchanged.
const MATH_FENCE_LANGS = new Set(["latex", "math", "tex", "katex"]);

function mathHtml(source: string, formula: string, display: boolean) {
  const rendered = katex.renderToString(formula.trim(), { displayMode: display, throwOnError: false });
  const tag = display ? "div" : "span";
  return `<${tag} class="rich-math${display ? " rich-math-block" : ""}" contenteditable="false" data-math-src="${escapeHtml(source)}">${rendered}</${tag}>`;
}

marked.use({
  renderer: {
    code(token) {
      const lang = (token.lang || "").trim().toLowerCase();
      if (!MATH_FENCE_LANGS.has(lang)) return false;
      // Blank lines split several formulas, as in the reading view.
      const formulas = token.text.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
      const rendered = formulas
        .map((formula) => katex.renderToString(formula, { displayMode: true, throwOnError: false }))
        .join("");
      return `<div class="rich-math rich-math-block" contenteditable="false" data-math-src="${escapeHtml(token.raw.trim())}">${rendered}</div>\n`;
    },
  },
  extensions: [
    {
      name: "mathBlock",
      level: "block",
      start: (source) => source.match(/\$\$|\\\[/)?.index,
      tokenizer(source) {
        const match = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/.exec(source);
        if (!match) return;
        return { type: "mathBlock", raw: match[0], text: match[1] ?? match[2] };
      },
      renderer(token) {
        const value = token as unknown as { raw: string; text: string };
        return mathHtml(value.raw.trim(), value.text, true) + "\n";
      },
    },
    {
      name: "mathInline",
      level: "inline",
      start: (source) => source.match(/\$|\\\(/)?.index,
      tokenizer(source) {
        const match =
          /^\$\$([^$]+?)\$\$/.exec(source) ||
          /^\$(?![\s$])([^$\n]+?)(?<!\s)\$(?!\d)/.exec(source) ||
          /^\\\(([\s\S]+?)\\\)/.exec(source);
        if (!match) return;
        return { type: "mathInline", raw: match[0], text: match[1], display: match[0].startsWith("$$") };
      },
      renderer(token) {
        const value = token as unknown as { raw: string; text: string; display: boolean };
        return mathHtml(value.raw, value.text, value.display);
      },
    },
  ],
});

function splitFrontmatter(raw: string) {
  const match = /^(---\r?\n[\s\S]*?\r?\n---\r?\n)([\s\S]*)$/.exec(raw);
  return match
    ? { frontmatter: match[1], body: match[2] }
    : { frontmatter: "", body: raw };
}

function safeHtml(markdown: string) {
  const parsed = marked.parse(markdown, { async: false }) as string;
  const document = new DOMParser().parseFromString(parsed, "text/html");
  document.querySelectorAll("script, style, iframe, object, embed").forEach((node) => node.remove());
  document.querySelectorAll("*").forEach((node) => {
    for (const attribute of [...node.attributes]) {
      if (
        attribute.name.toLowerCase().startsWith("on") ||
        /^(?:javascript|data):/i.test(attribute.value.trim())
      ) {
        node.removeAttribute(attribute.name);
      }
    }
  });
  return document.body.innerHTML;
}

const turndown = new TurndownService({
  bulletListMarker: "-",
  codeBlockStyle: "fenced",
  emDelimiter: "*",
  strongDelimiter: "**",
});
turndown.use(gfm);

turndown.addRule("math", {
  filter: (node) => node instanceof HTMLElement && node.hasAttribute("data-math-src"),
  replacement: (_content, node) => {
    const element = node as HTMLElement;
    const source = element.getAttribute("data-math-src") || "";
    return element.classList.contains("rich-math-block") ? `\n\n${source}\n\n` : source;
  },
});
turndown.addRule("highlight", {
  filter: ["mark"],
  replacement: (content) => `==${content}==`,
});
turndown.addRule("wikilink", {
  filter: (node) => node instanceof HTMLElement && node.hasAttribute("data-wikilink"),
  replacement: (content, node) => {
    const target = (node as HTMLElement).getAttribute("data-wikilink") || content;
    return content === target ? `[[${target}]]` : `[[${target}|${content}]]`;
  },
});

export function RichMarkdownEditor({
  value,
  onChange,
  onSave,
  onOpenInternal,
  onOpenExternal,
  linkTargets,
}: RichMarkdownEditorProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const frontmatterRef = useRef("");
  const lastValueRef = useRef("");
  const savedRangeRef = useRef<Range | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const app = useAppActions();
  const [suggest, setSuggest] = useState<{
    query: string;
    x: number;
    y: number;
    index: number;
  } | null>(null);

  const suggestions = useMemo(() => {
    if (!suggest || !linkTargets?.length) return [];
    const query = suggest.query.toLowerCase();
    const starts = linkTargets.filter((n) => n.toLowerCase().startsWith(query));
    const contains = linkTargets.filter(
      (n) => !n.toLowerCase().startsWith(query) && n.toLowerCase().includes(query),
    );
    return [...starts, ...contains].slice(0, 8);
  }, [suggest, linkTargets]);

  // An unfinished "[[query" immediately before the caret, if any.
  const findLinkTrigger = () => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed) return null;
    const node = selection.anchorNode;
    if (!node || node.nodeType !== Node.TEXT_NODE) return null;
    if (!editorRef.current?.contains(node)) return null;
    if (node.parentElement?.closest("[data-wikilink], code, pre")) return null;
    const offset = selection.anchorOffset;
    const match = /\[\[([^\][]*)$/.exec((node.textContent || "").slice(0, offset));
    if (!match) return null;
    return { node: node as Text, offset, query: match[1] };
  };

  const updateSuggest = () => {
    const trigger = findLinkTrigger();
    if (!trigger) {
      setSuggest(null);
      return;
    }
    const selection = window.getSelection()!;
    const range = selection.getRangeAt(0).cloneRange();
    let rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height && trigger.node.parentElement) {
      rect = trigger.node.parentElement.getBoundingClientRect();
    }
    setSuggest({
      query: trigger.query,
      x: Math.max(8, Math.min(rect.left, window.innerWidth - 290)),
      y: Math.min(rect.bottom + 4, window.innerHeight - 250),
      index: 0,
    });
  };

  const pickSuggestion = (name: string) => {
    const trigger = findLinkTrigger();
    setSuggest(null);
    if (!trigger) return;
    const range = document.createRange();
    range.setStart(trigger.node, trigger.offset - trigger.query.length - 2);
    range.setEnd(trigger.node, trigger.offset);
    range.deleteContents();
    const span = document.createElement("span");
    span.className = "rich-wikilink";
    span.setAttribute("data-wikilink", name);
    span.textContent = name;
    range.insertNode(span);
    const space = document.createTextNode(" ");
    span.after(space);
    const caret = document.createRange();
    caret.setStart(space, 1);
    caret.collapse(true);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(caret);
    sync();
  };

  const handleSuggestKeys = (event: React.KeyboardEvent) => {
    if (!suggest || !suggestions.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : suggestions.length - 1;
      setSuggest(
        (cur) =>
          cur && { ...cur, index: (cur.index + step) % suggestions.length },
      );
    } else if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      pickSuggestion(suggestions[suggest.index] ?? suggestions[0]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setSuggest(null);
    }
  };

  useEffect(() => {
    if (!editorRef.current || value === lastValueRef.current) return;
    const { frontmatter, body } = splitFrontmatter(value);
    frontmatterRef.current = frontmatter;
    editorRef.current.innerHTML = safeHtml(body);
    lastValueRef.current = value;
  }, [value]);

  const sync = () => {
    if (!editorRef.current) return;
    const body = turndown.turndown(editorRef.current.innerHTML).trim();
    const trailingNewline = valueRef.current.endsWith("\n") ? "\n" : "";
    const next = `${frontmatterRef.current}${body}${trailingNewline}`;
    lastValueRef.current = next;
    onChange(next);
  };

  const restoreSelection = () => {
    editorRef.current?.focus();
    const selection = window.getSelection();
    if (selection && savedRangeRef.current) {
      selection.removeAllRanges();
      selection.addRange(savedRangeRef.current);
    }
  };

  const command = (name: string, value?: string) => {
    restoreSelection();
    document.execCommand(name, false, value);
    sync();
  };

  const insertHtml = (html: string) => command("insertHTML", html);

  /** Run a menu item where the menu was opened: opening it took the focus. */
  const at = (range: Range | null, action: () => void) => () => {
    savedRangeRef.current = range;
    try {
      action();
    } finally {
      savedRangeRef.current = null;
    }
  };

  const wrapElement = (tag: "code" | "mark") => {
    restoreSelection();
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const element = document.createElement(tag);
    if (range.collapsed) {
      element.textContent = tag === "code" ? "code" : "highlight";
    } else {
      element.appendChild(range.extractContents());
    }
    range.insertNode(element);
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    sync();
  };

  const selectedText = () => {
    restoreSelection();
    return window.getSelection()?.toString() || "";
  };

  const addInternalLink = () => {
    const selection = selectedText();
    const target = window.prompt(
      "Note/material name or vault-relative path:",
      selection,
    );
    if (!target) return;
    const label = selection || window.prompt("Link text:", target) || target;
    insertHtml(
      `<span class="rich-wikilink" data-wikilink="${escapeHtml(target.trim())}">${escapeHtml(label)}</span>`,
    );
  };

  const addExternalLink = () => {
    const selection = selectedText();
    const url = window.prompt("External URL:", "https://");
    if (!url) return;
    const label = selection || window.prompt("Link text:", url) || url;
    insertHtml(`<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`);
  };

  const cut = async (range: Range | null) => {
    const text = range?.toString();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      at(range, () => command("delete"))();
    } catch {
      showToast("Couldn’t cut: the clipboard isn’t available.");
    }
  };

  const paste = async (range: Range | null) => {
    try {
      const text = await navigator.clipboard.readText();
      at(range, () => insertHtml(escapeHtml(text).replace(/\r?\n/g, "<br>")))();
    } catch {
      showToast("The browser didn’t allow reading the clipboard. Press Ctrl+V to paste.");
    }
  };

  const selectAll = () => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    window.getSelection()?.selectAllChildren(editor);
  };

  const openLink = (element: HTMLElement): boolean => {
    const internal = element.closest<HTMLElement>("[data-wikilink]");
    if (internal) {
      onOpenInternal(internal.dataset.wikilink || internal.textContent || "");
      return true;
    }
    const href = element.closest("a[href]")?.getAttribute("href");
    if (href == null) return false;
    if (/^(?:https?:|mailto:)/i.test(href)) onOpenExternal(href);
    else onOpenInternal(href);
    return true;
  };

  const onContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const editor = editorRef.current;
    if (!editor) return;
    const selection = window.getSelection();
    const byPointer = event.button === 2 || event.ctrlKey;
    if (byPointer && (!selection?.rangeCount || selection.isCollapsed)) {
      const caretFromPoint = (
        document as Document & {
          caretRangeFromPoint?: (x: number, y: number) => Range | null;
        }
      ).caretRangeFromPoint?.(event.clientX, event.clientY);
      if (caretFromPoint && editor.contains(caretFromPoint.startContainer)) {
        selection?.removeAllRanges();
        selection?.addRange(caretFromPoint);
      }
    }
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
    const text = range?.toString() ?? "";
    const target = event.target as HTMLElement;
    const link = target.closest<HTMLElement>("[data-wikilink], a[href]");
    const formula = target.closest<HTMLElement>("[data-math-src]")?.dataset.mathSrc;
    const run = (name: string, value?: string) => at(range, () => command(name, value));
    const html = (code: string) => at(range, () => insertHtml(code));

    const format: MenuItems = [
      { label: "Bold", run: run("bold") },
      { label: "Italic", run: run("italic") },
      { label: "Strikethrough", run: run("strikeThrough") },
      { label: "Inline code", run: at(range, () => wrapElement("code")) },
      { label: "Highlight", run: at(range, () => wrapElement("mark")) },
      "-",
      { label: "Clear formatting", run: run("removeFormat") },
    ];
    const paragraph: MenuItems = [
      { label: "Normal text", run: run("formatBlock", "p") },
      ...[1, 2, 3, 4, 5, 6].map((level) => ({
        label: `Heading ${level}`,
        run: run("formatBlock", `h${level}`),
      })),
      "-",
      { label: "Quote", run: run("formatBlock", "blockquote") },
      { label: "Bullet list", run: run("insertUnorderedList") },
      { label: "Numbered list", run: run("insertOrderedList") },
    ];
    const insert: MenuItems = [
      { label: "Link to a note…", run: at(range, addInternalLink) },
      { label: "Web link…", run: at(range, addExternalLink) },
      "-",
      {
        label: "Formula (LaTeX)…",
        run: at(range, () => {
          const source = window.prompt("Formula in LaTeX:", text || "x^2");
          if (source?.trim()) insertHtml(`${mathHtml(`$${source.trim()}$`, source, false)}&nbsp;`);
        }),
      },
      { label: "Code block", run: html("<pre><code>code</code></pre>") },
      { label: "Callout", run: html("<blockquote><strong>Note</strong><br>Callout text</blockquote>") },
      {
        label: "Table",
        run: html(
          "<table><thead><tr><th>Column 1</th><th>Column 2</th></tr></thead><tbody><tr><td><br></td><td><br></td></tr></tbody></table>",
        ),
      },
      { label: "Horizontal rule", run: html("<hr>") },
    ];
    openContextMenu(event, [
      link && { label: "Open link", icon: "external-link", run: () => void openLink(link) },
      formula && {
        label: "Copy formula as LaTeX",
        icon: "copy",
        run: () => void copyText(formula, "Formula copied"),
      },
      "-",
      { label: "Undo", icon: "rotate-ccw", run: run("undo") },
      { label: "Redo", icon: "refresh-cw", run: run("redo") },
      "-",
      { label: "Cut", disabled: !text, run: () => void cut(range) },
      { label: "Copy", icon: "copy", disabled: !text, run: () => void copyText(text) },
      { label: "Paste", run: () => void paste(range) },
      { label: "Select all", run: selectAll },
      "-",
      { label: "Format", icon: "pencil", items: format },
      { label: "Paragraph", icon: "align-left", items: paragraph },
      { label: "Insert", icon: "plus", items: insert },
      "-",
      ...(text.trim() ? textItems(text, event, app) : []),
    ]);
  };

  return (
    <div
      className="rich-editor-shell"
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void onSave(valueRef.current);
        }
        handleSuggestKeys(event);
      }}
    >
      <div className="rich-editor-toolbar" aria-label="Formatting toolbar">
        <button type="button" title="Bold" onMouseDown={(event) => event.preventDefault()} onClick={() => command("bold")}><strong>B</strong></button>
        <button type="button" title="Italic" onMouseDown={(event) => event.preventDefault()} onClick={() => command("italic")}><em>I</em></button>
        <button type="button" title="Heading 1" onMouseDown={(event) => event.preventDefault()} onClick={() => command("formatBlock", "h1")}>H1</button>
        <button type="button" title="Heading 2" onMouseDown={(event) => event.preventDefault()} onClick={() => command("formatBlock", "h2")}>H2</button>
        <button type="button" title="Normal paragraph" onMouseDown={(event) => event.preventDefault()} onClick={() => command("formatBlock", "p")}>¶</button>
        <button type="button" title="Bullet list" onMouseDown={(event) => event.preventDefault()} onClick={() => command("insertUnorderedList")}>• List</button>
        <button type="button" title="Numbered list" onMouseDown={(event) => event.preventDefault()} onClick={() => command("insertOrderedList")}>1. List</button>
        <button type="button" title="Quote" onMouseDown={(event) => event.preventDefault()} onClick={() => command("formatBlock", "blockquote")}>Quote</button>
      </div>
      <div
        ref={editorRef}
        className="rich-editor md"
        contentEditable
        suppressContentEditableWarning
        spellCheck
        onInput={() => {
          sync();
          updateSuggest();
        }}
        onScroll={() => setSuggest(null)}
        onBlur={() => setSuggest(null)}
        onContextMenu={onContextMenu}
        onClick={(event) => {
          if (openLink(event.target as HTMLElement)) event.preventDefault();
        }}
      />
      {suggest && suggestions.length > 0 && (
        <div className="link-suggest" style={{ left: suggest.x, top: suggest.y }}>
          {suggestions.map((name, i) => (
            <button
              type="button"
              key={name}
              className={`link-suggest-item${i === suggest.index ? " active" : ""}`}
              onMouseDown={(event) => {
                event.preventDefault();
                if (event.button !== 0) return;
                pickSuggestion(name);
              }}
            >
              {name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
