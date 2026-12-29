import { useMemo, useRef } from "react";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { autocompletion, type CompletionContext } from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState } from "@codemirror/state";
import { keymap, EditorView } from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo,
  redoDepth,
  undo,
  undoDepth,
} from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { openContextMenu, type MenuItems } from "./contextMenu";
import { textItems, useAppActions } from "./menus";
import { copyText, showToast } from "./toast";

interface HeadingContext {
  level: number;
  text: string;
  slug: string;
  lineFrom: number;
  sectionTo: number;
  content: string;
}

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  onSave: (value: string) => void | Promise<void>;
  onOpenInternal: (target: string) => void;
  onBookmarkHeading: (heading: string) => void;
  onExtractHeading: (
    filename: string,
    extractedContent: string,
    updatedDocument: string,
  ) => Promise<boolean>;
  linkTargets?: string[];
}

const headingSlug = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "");

/** The note a [[link]] or [text](note.md) at `pos` points to, if there is one. */
function linkAt(view: EditorView, pos: number): string | null {
  const line = view.state.doc.lineAt(pos);
  const offset = pos - line.from;
  const wiki = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]+)?\]\]/g;
  const relative = /\[[^\]]+\]\((?!https?:|mailto:)([^)]+)\)/g;
  for (const pattern of [wiki, relative]) {
    for (const match of line.text.matchAll(pattern)) {
      if (offset >= match.index && offset <= match.index + match[0].length) return match[1].trim();
    }
  }
  return null;
}

export function MarkdownEditor({
  value,
  onChange,
  onSave,
  onOpenInternal,
  onBookmarkHeading,
  onExtractHeading,
  linkTargets,
}: MarkdownEditorProps) {
  const editorRef = useRef<ReactCodeMirrorRef>(null);
  const saveRef = useRef(onSave);
  const openInternalRef = useRef(onOpenInternal);
  const linkTargetsRef = useRef(linkTargets);
  saveRef.current = onSave;
  openInternalRef.current = onOpenInternal;
  linkTargetsRef.current = linkTargets;
  const app = useAppActions();

  // Obsidian-style [[ link autocomplete: typing [[ opens a note-name picker;
  // completing fills the ]] (or reuses the pair closeBrackets already added).
  const wikilinkCompletions = (context: CompletionContext) => {
    const match = context.matchBefore(/\[\[[^\][]*$/);
    if (!match) return null;
    const names = linkTargetsRef.current ?? [];
    if (!names.length) return null;
    return {
      from: match.from + 2,
      options: names.map((name) => ({
        label: name,
        apply: (view: EditorView, _c: unknown, from: number, to: number) => {
          const closing = view.state.sliceDoc(to, to + 2) === "]]" ? "" : "]]";
          view.dispatch({
            changes: { from, to, insert: name + closing },
            selection: EditorSelection.cursor(from + name.length + 2),
          });
        },
      })),
      validFor: /^[^\][]*$/,
    };
  };

  const extensions = useMemo(
    () => [
      history(),
      markdown({ base: markdownLanguage }),
      EditorView.lineWrapping,
      EditorState.tabSize.of(2),
      autocompletion({ override: [wikilinkCompletions], icons: false }),
      keymap.of([
        ...defaultKeymap,
        ...historyKeymap,
        indentWithTab,
        {
          key: "Mod-s",
          preventDefault: true,
          run: (view) => {
            void saveRef.current(view.state.doc.toString());
            return true;
          },
        },
      ]),
      syntaxHighlighting(
        HighlightStyle.define([
          { tag: tags.heading1, color: "var(--text)", fontSize: "1.55em", fontWeight: "700" },
          { tag: tags.heading2, color: "var(--text)", fontSize: "1.35em", fontWeight: "700" },
          { tag: tags.heading3, color: "var(--text)", fontSize: "1.18em", fontWeight: "650" },
          { tag: tags.strong, color: "var(--text)", fontWeight: "700" },
          { tag: tags.emphasis, color: "var(--text)", fontStyle: "italic" },
          { tag: tags.link, color: "var(--accent)", textDecoration: "underline" },
          { tag: tags.url, color: "var(--accent)" },
          { tag: tags.monospace, color: "var(--warn)" },
          { tag: tags.quote, color: "var(--muted)", fontStyle: "italic" },
          { tag: tags.meta, color: "var(--muted)" },
          { tag: tags.processingInstruction, color: "var(--muted)" },
        ]),
      ),
      EditorView.theme({
        "&": {
          height: "100%",
          backgroundColor: "transparent",
          color: "var(--text)",
          fontSize: "calc(var(--base-font-size, 14px) + 1px)",
        },
        ".cm-scroller": {
          fontFamily: "var(--font, Inter, system-ui, sans-serif)",
          lineHeight: "1.65",
          overflow: "auto",
        },
        ".cm-content": { padding: "8px 0 80px", caretColor: "var(--accent)" },
        ".cm-line": { padding: "0 4px" },
        ".cm-gutters": {
          backgroundColor: "transparent",
          color: "var(--muted)",
          border: "none",
          paddingRight: "8px",
        },
        ".cm-activeLine, .cm-activeLineGutter": {
          backgroundColor: "color-mix(in srgb, var(--accent) 7%, transparent)",
        },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
          backgroundColor: "color-mix(in srgb, var(--accent) 28%, transparent) !important",
        },
        "&.cm-focused": { outline: "none" },
      }),
      EditorView.domEventHandlers({
        mousedown(event, view) {
          if (!(event.ctrlKey || event.metaKey) || event.button !== 0) return false;
          const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
          if (pos === null) return false;
          const target = linkAt(view, pos);
          if (!target) return false;
          openInternalRef.current(target);
          event.preventDefault();
          return true;
        },
      }),
    ],
    [],
  );

  const getView = () => editorRef.current?.view ?? null;

  const selectionInfo = () => {
    const view = getView();
    if (!view) return null;
    const range = view.state.selection.main;
    return {
      view,
      from: range.from,
      to: range.to,
      text: view.state.sliceDoc(range.from, range.to),
    };
  };

  const replaceRange = (from: number, to: number, insert: string, select?: [number, number]) => {
    const view = getView();
    if (!view) return;
    const anchor = select ? from + select[0] : from + insert.length;
    const head = select ? from + select[1] : anchor;
    view.dispatch({
      changes: { from, to, insert },
      selection: EditorSelection.single(anchor, head),
    });
    view.focus();
  };

  const wrapSelection = (before: string, after = before, placeholder = "text") => {
    const selection = selectionInfo();
    if (!selection) return;
    const body = selection.text || placeholder;
    replaceRange(
      selection.from,
      selection.to,
      `${before}${body}${after}`,
      selection.text
        ? undefined
        : [before.length, before.length + placeholder.length],
    );
  };

  const transformLines = (transform: (line: string, index: number) => string) => {
    const selection = selectionInfo();
    if (!selection) return;
    const startLine = selection.view.state.doc.lineAt(selection.from);
    const endLine = selection.view.state.doc.lineAt(selection.to);
    const source = selection.view.state.sliceDoc(startLine.from, endLine.to);
    replaceRange(
      startLine.from,
      endLine.to,
      source.split("\n").map(transform).join("\n"),
    );
  };

  const setHeading = (level: number) =>
    transformLines((line) => `${level ? `${"#".repeat(level)} ` : ""}${line.replace(/^#{1,6}\s+/, "")}`);

  const setLinePrefix = (prefix: string) =>
    transformLines((line, index) => `${prefix.replace("{n}", String(index + 1))}${line.replace(/^(?:[-*+] |\d+\. |> |-\s+\[[ xX]\]\s+)/, "")}`);

  const insertBlock = (text: string) => {
    const selection = selectionInfo();
    if (!selection) return;
    const insert = selection.text ? text.replace("{selection}", selection.text) : text.replace("{selection}", "");
    replaceRange(selection.from, selection.to, insert);
  };

  const addInternalLink = () => {
    const selection = selectionInfo();
    if (!selection) return;
    const target = window.prompt("Note name or vault-relative path:", selection.text);
    if (!target) return;
    const insert = selection.text && selection.text !== target
      ? `[[${target}|${selection.text}]]`
      : `[[${target}]]`;
    replaceRange(selection.from, selection.to, insert);
  };

  const addExternalLink = () => {
    const selection = selectionInfo();
    if (!selection) return;
    const url = window.prompt("External URL:", "https://");
    if (!url) return;
    const label = selection.text || window.prompt("Link text:", url) || url;
    replaceRange(selection.from, selection.to, `[${label}](${url})`);
  };

  const copySelection = async (cut: boolean) => {
    const selection = selectionInfo();
    if (!selection?.text) return;
    if (!cut) return copyText(selection.text);
    try {
      await navigator.clipboard.writeText(selection.text);
      replaceRange(selection.from, selection.to, "");
    } catch {
      showToast("Couldn’t cut: the clipboard isn’t available.");
    }
  };

  const pasteText = async () => {
    const selection = selectionInfo();
    if (!selection) return;
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      showToast("The browser didn’t allow reading the clipboard. Press Ctrl+V to paste.");
      return;
    }
    // Windows hands lines over with \r\n; the editor counts them as one character.
    replaceRange(selection.from, selection.to, text.replace(/\r\n?/g, "\n"));
  };

  const selectAll = () => {
    const view = getView();
    if (!view) return;
    view.dispatch({ selection: EditorSelection.single(0, view.state.doc.length) });
    view.focus();
  };

  const headingAt = (position: number): HeadingContext | null => {
    const view = getView();
    if (!view) return null;
    const line = view.state.doc.lineAt(position);
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line.text);
    if (!match) return null;
    const level = match[1].length;
    let sectionTo = view.state.doc.length;
    for (let number = line.number + 1; number <= view.state.doc.lines; number++) {
      const next = view.state.doc.line(number);
      const nextHeading = /^(#{1,6})\s+/.exec(next.text);
      if (nextHeading && nextHeading[1].length <= level) {
        sectionTo = Math.max(line.to, next.from - 1);
        break;
      }
    }
    return {
      level,
      text: match[2],
      slug: headingSlug(match[2]),
      lineFrom: line.from,
      sectionTo,
      content: view.state.sliceDoc(line.from, sectionTo),
    };
  };

  const renameHeading = (heading: HeadingContext) => {
    const name = window.prompt("Rename heading:", heading.text);
    if (!name) return;
    const view = getView();
    if (!view) return;
    const line = view.state.doc.lineAt(heading.lineFrom);
    replaceRange(line.from, line.to, `${"#".repeat(heading.level)} ${name}`);
  };

  const extractHeading = async (heading: HeadingContext) => {
    const filename = window.prompt("Extract heading to note:", heading.text);
    if (!filename) return;
    const view = getView();
    if (!view) return;
    const target = filename.replace(/\.(md|markdown|txt)$/i, "");
    const updated =
      view.state.sliceDoc(0, heading.lineFrom) +
      `[[${target}]]` +
      view.state.sliceDoc(heading.sectionTo);
    await onExtractHeading(filename, heading.content, updated);
  };

  const onContextMenu = (event: React.MouseEvent) => {
    const view = getView();
    if (!view) return;
    const current = view.state.selection.main;
    // From the keyboard the menu is about the cursor, not about the pointer.
    // Beside or below the text it is about the nearest place in it.
    const pointer = event.button === 2 || event.ctrlKey;
    const coords = { x: event.clientX, y: event.clientY };
    const pos = pointer ? view.posAtCoords(coords, false) : current.head;
    const onText = !pointer || view.posAtCoords(coords) !== null;
    if (!event.shiftKey && (pos < current.from || pos > current.to)) {
      view.dispatch({ selection: EditorSelection.cursor(pos) });
    }
    const { from, to, empty } = view.state.selection.main;
    const text = view.state.sliceDoc(from, to);
    const link = onText && linkAt(view, pos);
    const heading = headingAt(pos);

    const format: MenuItems = [
      { label: "Bold", run: () => wrapSelection("**") },
      { label: "Italic", run: () => wrapSelection("*") },
      { label: "Strikethrough", run: () => wrapSelection("~~") },
      { label: "Inline code", run: () => wrapSelection("`") },
      { label: "Highlight", run: () => wrapSelection("==") },
      { label: "Formula", run: () => wrapSelection("$", "$", "x^2") },
    ];
    const paragraph: MenuItems = [
      { label: "Normal text", run: () => setHeading(0) },
      ...[1, 2, 3, 4, 5, 6].map((level) => ({ label: `Heading ${level}`, run: () => setHeading(level) })),
      "-",
      { label: "Quote", run: () => setLinePrefix("> ") },
      { label: "Bullet list", run: () => setLinePrefix("- ") },
      { label: "Numbered list", run: () => setLinePrefix("{n}. ") },
      { label: "Task list", run: () => setLinePrefix("- [ ] ") },
    ];
    const insert: MenuItems = [
      { label: "Link to a note…", run: addInternalLink },
      { label: "Web link…", run: addExternalLink },
      "-",
      { label: "Code block", run: () => insertBlock("```\n{selection}\n```") },
      { label: "Formula block", run: () => insertBlock("$$\n{selection}\n$$") },
      { label: "Callout", run: () => insertBlock("> [!NOTE]\n> {selection}") },
      { label: "Table", run: () => insertBlock("| Column 1 | Column 2 |\n| --- | --- |\n|  |  |") },
      { label: "Horizontal rule", run: () => insertBlock("\n---\n") },
    ];
    openContextMenu(event, [
      link && { label: `Open “${link}”`, icon: "file-text", run: () => openInternalRef.current(link) },
      "-",
      { label: "Undo", icon: "rotate-ccw", disabled: !undoDepth(view.state), run: () => void undo(view) },
      { label: "Redo", icon: "refresh-cw", disabled: !redoDepth(view.state), run: () => void redo(view) },
      "-",
      { label: "Cut", disabled: empty, run: () => void copySelection(true) },
      { label: "Copy", icon: "copy", disabled: empty, run: () => void copySelection(false) },
      { label: "Paste", run: () => void pasteText() },
      { label: "Select all", run: selectAll },
      "-",
      { label: "Format", icon: "pencil", items: format },
      { label: "Paragraph", icon: "align-left", items: paragraph },
      { label: "Insert", icon: "plus", items: insert },
      "-",
      ...(text.trim() ? textItems(text, event, app) : []),
      "-",
      heading && { label: "Rename this heading…", icon: "pencil", run: () => renameHeading(heading) },
      heading && {
        label: "Bookmark this heading",
        icon: "book",
        run: () => onBookmarkHeading(heading.slug),
      },
      heading && {
        label: "Move this section to a new note…",
        icon: "file-plus",
        run: () => void extractHeading(heading),
      },
    ]);
  };

  return (
    <div className="markdown-editor-shell" onContextMenu={onContextMenu}>
      <CodeMirror
        ref={editorRef}
        value={value}
        height="100%"
        extensions={extensions}
        onChange={onChange}
        basicSetup={{
          lineNumbers: false,
          foldGutter: true,
          highlightActiveLine: true,
          highlightSelectionMatches: true,
          bracketMatching: true,
          closeBrackets: true,
          autocompletion: false,
          searchKeymap: true,
        }}
      />
    </div>
  );
}
