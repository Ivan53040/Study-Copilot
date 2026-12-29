// The notes workspace (Obsidian-style): file tree, tabs, reading view and
// editors, outline and mentions, plus file actions. This file wires the parts
// in ./notes together and owns the open note, its draft and saving.

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api } from "../api";
import { stripFrontmatter, wikilinksToMd } from "../markdown";
import { useAppActions, wikilink } from "../menus";
import { openExternalUrl } from "../openExternal";
import { copyText } from "../toast";
import type { MentionGroup, MentionSpan, NoteMentions, TreeNode, VaultNote } from "../types";
import { BacklinkReviewDialog, useBacklinkReview } from "./notes/BacklinkReviewDialog";
import { useDesktopFileDrop, useTreeDrag } from "./notes/dragDrop";
import { FileTree } from "./notes/FileTree";
import { FindBar, useFindReplace } from "./notes/FindBar";
import { FolderPicker } from "./notes/FolderPicker";
import { FormatPreviewDialog, useFormatPreview } from "./notes/FormatPreviewDialog";
import { NewTabPicker } from "./notes/NewTabPicker";
import { NotePane, preloadEditors, type PaneEditing } from "./notes/NotePane";
import { createNoteMenus, type ItemType } from "./notes/noteMenus";
import { OrganizerDialog, useOrganizer } from "./notes/OrganizerDialog";
import { OutlinePanel } from "./notes/OutlinePanel";
import {
  ancestorsOf,
  basename,
  collectFolders,
  findNode,
  folderOf,
  isNewTab,
  isTextNote,
  noteNames,
  slug,
  stripExt,
} from "./notes/paths";
import { useNoteTabs, usePanelWidths, useStoredNumber, useStoredSet, useStoredState } from "./notes/state";
import { TabBar, type NoteActions, type ViewMode } from "./notes/TabBar";
import { TranslationTooltip, useHoverTranslation } from "./notes/TranslationLayer";
import type { InlineNoteTranslation } from "./notes/translation";
import { VersionHistoryDialog, useVersionHistory } from "./notes/VersionHistoryDialog";
import { useWikiComponents } from "./notes/wikiComponents";

const LocalGraph = lazy(() => import("../LocalGraph").then((m) => ({ default: m.LocalGraph })));

const withExtension = (value: string) => (isTextNote(value) ? value : `${value}.md`);

export function NotesPage({
  path,
  openSeq = 0,
  tocOpen,
  treeOpen,
  detached = false,
  onActiveChange,
}: {
  path: string | null;
  /** Bumped on every open request, so re-opening the same note re-focuses it. */
  openSeq?: number;
  tocOpen: boolean;
  treeOpen: boolean;
  detached?: boolean;
  /** Reports the note shown in the active tab (null for none / a new tab). */
  onActiveChange?: (path: string | null) => void;
}) {
  // ---- Tree, tabs, layout -------------------------------------------------
  const [tree, setTree] = useState<TreeNode | null>(null);
  const {
    tabs, setTabs, active, setActive, activeRef, openNewTab, pickInNewTab, openInTab, closeTab, closeTabs,
  } = useNoteTabs({ detached, path });
  const [expanded, setExpanded] = useStoredSet("ws.expanded");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const { treeWidth, tocWidth, startResize } = usePanelWidths();
  const [align, setAlign] = useStoredState<"left" | "center">(
    "ws.align",
    (raw) => (raw as "left" | "center") || "left",
    (value) => value,
  );
  const [readingZoom, setReadingZoom] = useStoredNumber("ws.readingZoom", 100);
  const [bookmarks, setBookmarks] = useStoredSet("ws.bookmarks");
  const [backlinksInDocument, setBacklinksInDocument] = useStoredState(
    "ws.backlinksInDocument",
    (raw) => raw === "true",
    String,
  );
  const activeRowRef = useRef<HTMLDivElement>(null);

  // ---- The open note --------------------------------------------------------
  const [note, setNote] = useState<VaultNote | null>(null);
  const [viewMode, setViewMode] = useState<ViewMode>("read");
  const editing = viewMode !== "read";
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [pendingHeading, setPendingHeading] = useState<string | null>(null);
  const [mentions, setMentions] = useState<NoteMentions | null>(null);
  /** The note or folder "Move to…" is choosing a folder for. */
  const [moving, setMoving] = useState<{ path: string; type: ItemType } | null>(null);
  /** No input while files are being renamed, moved or deleted. */
  const [held, setHeld] = useState(false);
  const [inlineTranslation, setInlineTranslation] = useState<InlineNoteTranslation | null>(null);
  const [wholeNoteTranslating, setWholeNoteTranslating] = useState(false);
  const [split, setSplit] = useState<"right" | "down" | null>(null);
  const [splitPath, setSplitPath] = useState<string | null>(null);
  const [splitNote, setSplitNote] = useState<VaultNote | null>(null);
  const [showLocalGraph, setShowLocalGraph] = useState(false);

  const flash = (m: string) => {
    setBanner(m);
    setTimeout(() => setBanner(null), 4000);
  };
  const refreshTree = () => api.vaultTree().then(setTree);
  /** Re-read a note from disk into the page (and the draft). */
  const reload = async (notePath: string) => {
    const fresh = await api.vaultNote(notePath);
    setNote(fresh);
    setDraft(fresh.content);
  };
  const currentFolder = active?.includes("/") ? active.slice(0, active.lastIndexOf("/")) : "";

  // Warm the editors once the page has settled, so the first edit is instant.
  useEffect(() => {
    const timer = window.setTimeout(preloadEditors, 2500);
    return () => window.clearTimeout(timer);
  }, []);

  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;
  useEffect(() => {
    onActiveChangeRef.current?.(active && !isNewTab(active) ? active : null);
  }, [active]);

  useEffect(() => {
    api
      .vaultTree()
      .then((t) => {
        setTree(t);
      })
      .catch((e) => setError((e as Error).message));
  }, []);

  // External open request (graph / quick-open) -> open in a tab.
  useEffect(() => {
    if (path) openInTab(path, true);
  }, [path, openSeq, openInTab]);

  // Load the active note (skip empty "new tab" placeholders).
  useEffect(() => {
    // Anything typed but not yet autosaved must survive a note/tab switch.
    if (note && draft !== note.content) {
      void api.vaultSaveNote(note.path, draft).catch(() => undefined);
    }
    if (!active || isNewTab(active)) {
      setNote(null);
      setInlineTranslation(null);
      return;
    }
    setViewMode("read");
    setInlineTranslation(null);
    setError(null);
    setExpanded((prev) => new Set([...prev, ...ancestorsOf(active)]));

    // Text first, links second. Both requests start together; if the links
    // arrive within a moment they render with the text in one pass, otherwise
    // the text shows straight away and the links are merged in when ready.
    let alive = true;
    const LINK_GRACE_MS = 120;
    const linksRequest = api.vaultNoteLinks(active);
    api
      .vaultNote(active, { links: false })
      .then((n) => {
        if (!alive) return;
        let shown = false;
        const show = (links?: Pick<VaultNote, "links" | "backlinks">) => {
          shown = true;
          setNote({ ...n, ...(links ?? {}), links_loaded: Boolean(links) });
          setDraft(n.content);
        };
        const timer = window.setTimeout(() => alive && !shown && show(), LINK_GRACE_MS);
        linksRequest
          .then((l) => {
            if (!alive) return;
            if (!shown) {
              window.clearTimeout(timer);
              show(l);
            } else {
              setNote((current) =>
                current && current.path === n.path
                  ? { ...current, links: l.links, backlinks: l.backlinks, links_loaded: true }
                  : current,
              );
            }
          })
          .catch(() => {
            if (alive && !shown) {
              window.clearTimeout(timer);
              show();
            }
          });
      })
      .catch((e) => alive && setError((e as Error).message));
    return () => {
      alive = false;
    };
  }, [active]);

  useEffect(() => {
    if (!splitPath) {
      setSplitNote(null);
      return;
    }
    api.vaultNote(splitPath).then(setSplitNote).catch(() => setSplitNote(null));
  }, [splitPath]);

  // A note being translated in the background: poll until it's done.
  useEffect(() => {
    if (!note || editing || !note.content.includes('translated_status: "running"')) {
      return;
    }
    const timer = window.setInterval(() => {
      api
        .vaultNote(note.path)
        .then((fresh) => {
          setNote(fresh);
          setDraft(fresh.content);
          if (!fresh.content.includes('translated_status: "running"')) {
            void refreshTree();
            flash(
              fresh.content.includes('translated_status: "failed"')
                ? "Translation failed. The note has the error details."
                : "Translation finished.",
            );
          }
        })
        .catch(() => undefined);
    }, 8000);
    return () => window.clearInterval(timer);
  }, [editing, note]);

  useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [note]);

  useEffect(() => {
    if (!note || !pendingHeading || editing) return;
    const timer = window.setTimeout(() => {
      document.getElementById(pendingHeading)?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
      setPendingHeading(null);
    }, 80);
    return () => window.clearTimeout(timer);
  }, [editing, note, pendingHeading]);

  // ---- Links ----------------------------------------------------------------
  const linkMap = useMemo(() => {
    const m: Record<string, string | null> = {};
    note?.links.forEach((l) => (m[l.name.toLowerCase()] = l.path));
    return m;
  }, [note]);

  useEffect(() => {
    setMentions(null);
    if (!note?.path) return;
    let alive = true;
    api
      .vaultBacklinks(note.path)
      .then((m) => alive && setMentions(m))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [note?.path]);

  // Every note name in the vault, for [[ link autocomplete in the editors.
  const linkTargets = useMemo(() => noteNames(tree), [tree]);

  const linkUnlinkedMention = async (group: MentionGroup, m: MentionSpan) => {
    if (!note) return;
    try {
      await api.vaultLinkMention({
        source_path: group.path,
        target_path: note.path,
        line: m.line,
        start: m.start,
        end: m.end,
      });
      flash(`Linked mention in ${group.title}.`);
      setMentions(await api.vaultBacklinks(note.path));
    } catch (e) {
      flash(String((e as Error).message ?? e));
    }
  };

  /**
   * Follow a link from the open note: lecture files open in their app; notes
   * resolve like Obsidian (link map, vault root, then next to this note), and
   * an unresolved note link creates the note beside this one.
   */
  const openLinkedNote = useCallback(
    async (rawTarget: string, newTab = true) => {
      if (!rawTarget) return;
      const decoded = decodeURIComponent(rawTarget)
        .replace(/^wikilink:/i, "")
        .replace(/^https?:\/\/tauri\.localhost\/?/i, "")
        .replace(/^\.\//, "");
      const [targetWithoutHeading, heading] = decoded.split("#", 2);
      const labelMatch = linkMap[targetWithoutHeading.toLowerCase()];
      const currentDir = folderOf(note?.path);
      if (/\.(pdf|pptx?|docx?)$/i.test(targetWithoutHeading)) {
        const materialCandidates = [
          targetWithoutHeading,
          currentDir && !targetWithoutHeading.startsWith(currentDir)
            ? currentDir + targetWithoutHeading
            : null,
        ].filter((value): value is string => !!value);
        for (const candidate of materialCandidates) {
          try {
            await api.vaultOpenExternal(candidate);
            return;
          } catch {
            // Try the next vault-relative material path.
          }
        }
      }
      const candidates = [
        labelMatch,
        targetWithoutHeading ? withExtension(targetWithoutHeading) : null,
        targetWithoutHeading && currentDir && !targetWithoutHeading.startsWith(currentDir)
          ? withExtension(currentDir + targetWithoutHeading)
          : null,
      ].filter((value, index, values): value is string =>
        !!value && values.indexOf(value) === index
      );
      let target: string | null = null;
      for (const candidate of candidates) {
        try {
          await api.vaultNote(candidate, { links: false }); // existence check only
          target = candidate;
          break;
        } catch {
          // Try the next valid Obsidian resolution (root-relative, then note-relative).
        }
      }
      if (!target && targetWithoutHeading) {
        // Unresolved note link: create it beside the current note (Obsidian-style).
        const ext = /\.([a-z0-9]{1,6})$/i
          .exec(targetWithoutHeading)?.[1]
          ?.toLowerCase();
        if (ext && !["md", "markdown", "txt"].includes(ext)) return;
        const newPath = withExtension(currentDir + targetWithoutHeading);
        try {
          await api.vaultCreateNote(newPath, `# ${stripExt(targetWithoutHeading)}\n\n`);
          await refreshTree();
          flash(`Created "${newPath}".`);
          target = newPath;
        } catch (e) {
          flash((e as Error).message);
          return;
        }
      }
      if (heading) setPendingHeading(slug(heading));
      if (target) openInTab(target, newTab);
    },
    [linkMap, note?.path, openInTab],
  );

  const components = useWikiComponents({
    linkMap,
    notePath: note?.path,
    openLinkedNote,
    openExternalUrl,
  });

  const rendered = useMemo(
    () => (note ? wikilinksToMd(stripFrontmatter(note.content)) : ""),
    [note],
  );

  /** Append [[links]] (notes) or ![[embeds]] (other files) to the open note. */
  const addLinksToCurrentNote = useCallback(
    async (paths: string[]) => {
      if (!note || !paths.length) return;
      const links = paths.map((item) => {
        const ext = item.split(".").pop()?.toLowerCase();
        if (ext === "md" || ext === "markdown" || ext === "txt") {
          return `[[${item.replace(/\.(md|markdown|txt)$/i, "")}]]`;
        }
        return `![[${item}]]`;
      });
      // The draft, not note.content: typing that isn't autosaved yet must stay.
      const updated = `${draftRef.current.trimEnd()}\n\n${links.join("\n")}\n`;
      await api.vaultSaveNote(note.path, updated);
      await reload(note.path);
      flash(`Added ${paths.length} file link${paths.length === 1 ? "" : "s"}`);
    },
    [note],
  );

  const dropActive = useDesktopFileDrop({
    currentFolder,
    onImported: async (folder) => {
      await refreshTree();
      setExpanded((previous) => new Set([...previous, folder]));
    },
    onLinkIntoNote: addLinksToCurrentNote,
    flash,
  });

  // ---- Tree actions -----------------------------------------------------------
  const toggleFolder = (p: string) =>
    setExpanded((prev) => {
      const n = new Set(prev);
      n.has(p) ? n.delete(p) : n.add(p);
      return n;
    });

  const exists = (path: string) => findNode(tree, path) !== null;

  const newNote = async (folder = "") => {
    const name = window
      .prompt(folder ? `New note in “${basename(folder)}”:` : "New note (optionally Folder/Name):")
      ?.trim();
    if (!name) return;
    const p = withExtension(folder ? `${folder}/${name}` : name);
    const existing = findNode(tree, p);
    if (existing) {
      openInTab(existing.path, true);
      flash(`“${existing.name}” already exists, so it was opened instead.`);
      return;
    }
    try {
      const { path } = await api.vaultCreateNote(p, `# ${stripExt(basename(p))}\n\n`);
      await refreshTree();
      setExpanded((prev) => new Set([...prev, ...ancestorsOf(path)]));
      openInTab(path, true);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const importLectureMaterials = async (folder = "Lecture Materials") => {
    if (!("__TAURI_INTERNALS__" in window)) {
      flash("Lecture-material browsing is available in the desktop app.");
      return;
    }
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const selected = await open({
        multiple: true,
        directory: false,
        title: "Add lecture PDFs or PowerPoint slides",
        filters: [
          { name: "Lecture materials", extensions: ["pdf", "pptx", "ppt"] },
        ],
      });
      const paths = Array.isArray(selected)
        ? selected.filter((value): value is string => typeof value === "string")
        : typeof selected === "string"
          ? [selected]
          : [];
      if (!paths.length) return;
      await api.vaultCreateFolder(folder);
      const imported = await api.vaultImport(paths, folder);
      const scan = await api.scanVault();
      await refreshTree();
      setExpanded((previous) => new Set([...previous, folder]));
      const legacyPpt = paths.some((item) => /\.ppt$/i.test(item));
      flash(
        `Added ${imported.count} lecture file${imported.count === 1 ? "" : "s"} and indexed ${scan.new + scan.updated}.` +
        (legacyPpt ? " Legacy .ppt files must be saved as .pptx or PDF to become searchable." : ""),
      );
    } catch (error) {
      flash((error as Error).message);
    }
  };

  const newFolder = async (parent = "") => {
    const name = window
      .prompt(parent ? `New folder in “${basename(parent)}”:` : "New folder (optionally Parent/Child):")
      ?.trim();
    if (!name) return;
    const p = parent ? `${parent}/${name}` : name;
    try {
      await api.vaultCreateFolder(p);
      await refreshTree();
      setExpanded((prev) => new Set([...prev, p, ...ancestorsOf(p)]));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** Expand the tree down to a note (the active one) and scroll it into view. */
  const reveal = (path = active) => {
    if (!path || isNewTab(path)) return;
    setExpanded((prev) => new Set([...prev, ...ancestorsOf(path)]));
    // The tree marks the active note, so that's the one it can scroll to.
    if (path !== active) setActive(path);
    setTimeout(() => activeRowRef.current?.scrollIntoView({ block: "center" }), 50);
  };

  const allFolders = tree ? collectFolders(tree) : [];
  const allExpanded = expanded.size >= allFolders.length && allFolders.length > 0;
  const toggleExpandAll = () =>
    setExpanded(allExpanded ? new Set() : new Set(allFolders));

  const duplicatePath = async (source: string) => {
    const ext = source.match(/\.(md|markdown|txt)$/i)?.[0] ?? ".md";
    const stem = source.slice(0, -ext.length);
    let candidate = `${stem} copy${ext}`;
    let number = 2;
    while (exists(candidate)) candidate = `${stem} copy ${number++}${ext}`;
    try {
      await settleDraft();
      const result = await api.vaultCopy(source, candidate);
      await refreshTree();
      openInTab(result.to, true);
      flash("Note duplicated");
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const isAt = (path: string, target: string) => path === target || path.startsWith(`${target}/`);

  /** Save typing that isn't on disk yet. */
  const settleDraft = async () => {
    const open = noteRef.current;
    if (!open || draftRef.current === open.content) return;
    if (!(await saveRef.current(false))) throw new Error(`“${open.name}” couldn’t be saved, so nothing else was done.`);
  };

  /**
   * Rename, move or delete files. Typing is saved first, and nothing can be
   * typed until it's done: a later save would bring back the file at its old
   * place, or undo the links that were just updated.
   */
  const rearrange = async (work: () => Promise<void>) => {
    const focused = document.activeElement;
    flushSync(() => setHeld(true));
    try {
      await settleDraft();
      await work();
    } catch (e) {
      flash((e as Error).message);
    } finally {
      flushSync(() => setHeld(false));
      if (document.activeElement === document.body && focused instanceof HTMLElement && focused.isConnected) {
        focused.focus({ preventScroll: true });
      }
    }
  };

  /** Links in the open note may have been updated on disk with a rename or move. */
  const reloadUpdatedLinks = async (source: string, linksUpdated: number) => {
    const open = noteRef.current;
    if (linksUpdated && open && !isAt(open.path, source)) await reload(open.path);
  };

  /** Follow a renamed or moved note or folder in everything that points to it. */
  const followMove = (from: string, to: string) => {
    const moved = (path: string) =>
      isAt(path, from) || path.startsWith(`${from}#`) ? `${to}${path.slice(from.length)}` : path;
    const movedAll = (paths: Set<string>) => new Set([...paths].map(moved));
    setTabs((previous) => previous.map(moved));
    if (activeRef.current) setActive(moved(activeRef.current));
    setSplitPath((path) => path && moved(path));
    setExpanded(movedAll);
    setBookmarks(movedAll);
  };

  const renamePath = async (source: string, type: ItemType) => {
    const name = window.prompt(`Rename ${type === "folder" ? "folder" : "note"} to:`, basename(source))?.trim();
    if (!name || name === basename(source)) return;
    await rearrange(async () => {
      const target = folderOf(source) + (type === "folder" ? name : withExtension(name));
      const result = await api.vaultRename(source, target);
      followMove(source, result.to);
      await reloadUpdatedLinks(source, result.links_updated);
      await refreshTree();
      if (result.links_updated > 0) {
        flash(`Updated links in ${result.links_updated} note${result.links_updated === 1 ? "" : "s"}.`);
      }
    });
  };

  const deletePath = async (target: string) => {
    if (!window.confirm(`Delete "${basename(target)}"?\nIt is moved to a backup (reversible).`)) return;
    await rearrange(async () => {
      await api.vaultDelete(target);
      closeTabs((tab) => isAt(tab, target));
      if (splitPath && isAt(splitPath, target)) closeSplit();
      setExpanded((previous) => new Set([...previous].filter((folder) => !isAt(folder, target))));
      await refreshTree();
      flash("Deleted (backup kept)");
    });
  };

  const movePathToFolder = async (source: string, targetFolder: string) => {
    if (source === targetFolder || targetFolder.startsWith(`${source}/`)) return;
    await rearrange(async () => {
      const result = await api.vaultMove(source, targetFolder);
      followMove(source, result.to);
      await reloadUpdatedLinks(source, result.links_updated);
      await refreshTree();
      setExpanded((previous) => new Set([...previous, targetFolder]));
      flash(`Moved to ${targetFolder || "vault root"}`);
    });
  };

  const treeDrag = useTreeDrag({
    onMoveToFolder: (source, folder) => void movePathToFolder(source, folder),
    onLinkIntoNote: (source) => void addLinksToCurrentNote([source]),
  });

  const openBookmark = (bookmark: string) => {
    const [target, heading] = bookmark.split("#", 2);
    if (heading) setPendingHeading(heading);
    openInTab(target, true);
  };

  // ---- Saving -----------------------------------------------------------------
  /** Resolves to false when the note could not be saved. */
  const save = async (closeAfter = true, content = draft): Promise<boolean> => {
    if (!note) return false;
    // By the time the answer comes, another note can be open (and typed in).
    const stillOpen = () => noteRef.current?.path === note.path;
    setSaving(true);
    setError(null);
    try {
      await api.vaultSaveNote(note.path, content);
      const fresh = await api.vaultNote(note.path);
      if (!stillOpen()) return true;
      setNote((current) => (current?.path === note.path ? fresh : current));
      // Keep typing that landed while the save was in flight.
      setDraft((current) => (current === content ? fresh.content : current));
      if (closeAfter) setViewMode("read");
      return true;
    } catch (e) {
      if (stillOpen()) setError((e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const saveRef = useRef(save);
  saveRef.current = save;
  const dirty = !!note && editing && draft !== note.content;

  // Autosave: after ~1.2s of quiet typing the note saves itself (Obsidian-style).
  useEffect(() => {
    if (!dirty || saving) return;
    const timer = window.setTimeout(() => void saveRef.current(false), 1200);
    return () => window.clearTimeout(timer);
  }, [dirty, draft, editing, note, saving]);

  // Don't let a window close/refresh silently drop unsaved edits.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // Ctrl+S anywhere on the page (the editors handle their own shortcut).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
      const el = event.target as HTMLElement | null;
      if (el?.closest(".cm-editor, .rich-editor-shell")) return;
      if (!dirty) return;
      event.preventDefault();
      void saveRef.current(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dirty]);

  // Last-resort flush: save pending edits if the page unmounts mid-edit.
  const noteRef = useRef(note);
  const draftRef = useRef(draft);
  noteRef.current = note;
  draftRef.current = draft;
  useEffect(
    () => () => {
      const last = noteRef.current;
      if (last && draftRef.current !== last.content) {
        void api.vaultSaveNote(last.path, draftRef.current).catch(() => undefined);
      }
    },
    [],
  );

  const changeView = async (next: ViewMode) => {
    if (!note) return;
    if (next === "read" && editing && draft !== note.content) await save(false);
    setViewMode(next);
  };

  // ---- Editor callbacks ---------------------------------------------------------
  const bookmarkHeading = (heading: string) => {
    if (!active) return;
    const target = `${active}#${heading}`;
    setBookmarks((previous) => new Set([...previous, target]));
    flash("Heading bookmarked");
  };

  /** Move a heading's section into its own note (from the source editor). */
  const extractHeading = async (
    filename: string,
    extractedContent: string,
    updatedDocument: string,
  ) => {
    if (!note) return false;
    let target = withExtension(filename.trim());
    if (!target.includes("/") && currentFolder) target = `${currentFolder}/${target}`;
    if (target === note.path) {
      flash("Choose a different note name");
      return false;
    }
    try {
      let exists = false;
      try {
        await api.vaultNote(target);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists && !window.confirm(`"${target}" already exists. Replace it?`)) return false;
      await api.vaultSaveNote(target, extractedContent);
      await api.vaultSaveNote(note.path, updatedDocument);
      await reload(note.path);
      await refreshTree();
      flash(`Extracted heading to ${target}`);
      return true;
    } catch (error) {
      flash((error as Error).message);
      return false;
    }
  };

  const paneEditing: PaneEditing = {
    viewMode,
    draft,
    setDraft,
    save: (value) => void save(false, value),
    openFromSource: (target) => {
      const [rawTarget, heading] = target.split("#", 2);
      const cleanTarget = rawTarget.replace(/^\.\//, "");
      if (heading) setPendingHeading(slug(heading));
      openInTab(withExtension(cleanTarget), true);
    },
    openLinkedNote: (target, newTab) => void openLinkedNote(target, newTab),
    openExternalUrl: (url) => void openExternalUrl(url),
    bookmarkHeading,
    extractHeading,
    linkTargets,
  };

  // ---- Dialogs and panels ---------------------------------------------------------
  const translation = useHoverTranslation();

  const organizer = useOrganizer({
    setError,
    onApplied: async (applied) => {
      setTabs([]);
      setActive(null);
      setExpanded(new Set());
      await refreshTree();
      flash(`Applied ${applied} organization change(s).`);
    },
  });

  const review = useBacklinkReview({
    flash,
    onLinked: async (target, group) => {
      if (note?.path === target.path) setMentions(await api.vaultBacklinks(target.path));
      if (active === group.path) await reload(group.path);
    },
  });

  const history = useVersionHistory({ path: active, flash, reload });

  const format = useFormatPreview({
    path: note?.path ?? null,
    currentContent: () => (editing ? draft : note?.content ?? ""),
    setError,
    flash,
    reload,
  });

  const findReplace = useFindReplace({
    note,
    active,
    source: () => (editing ? draft : note?.content ?? ""),
    setDraft,
    flash,
    reload,
  });

  const translateWholeNote = async () => {
    if (!note) return;
    if (editing && draft !== note.content) {
      flash("Save this note before translating it");
      return;
    }
    translation.clearHover();
    setInlineTranslation(null);
    setWholeNoteTranslating(true);
    flash("Translating note into a new Chinese Markdown file...");
    try {
      const result = await api.translateWholeNote(note.path, true);
      await refreshTree();
      setExpanded((previous) => new Set([...previous, ...ancestorsOf(result.path)]));
      openInTab(result.path, true);
      flash(
        result.status === "running"
          ? `Created translated note: ${result.title}. Translation is continuing in the background.`
          : `Created translated note: ${result.title}`,
      );
    } catch (error) {
      flash((error as Error).message);
    } finally {
      setWholeNoteTranslating(false);
    }
  };

  const openSplit = (direction: "right" | "down", target: string | null = active) => {
    if (!target) return;
    setSplit(direction);
    setSplitPath(target);
  };
  const closeSplit = () => {
    setSplit(null);
    setSplitPath(null);
  };
  const newSplitTab = () => {
    setSplitPath(null);
    setSplitNote(null);
  };

  // ---- Actions on the active note (tab bar and ⋮ menu) ----------------------------
  const actionable = !!note && !isNewTab(active);

  /** Run `action` on the active note, reporting failures in the banner. */
  const onActive = (action: (target: string) => Promise<unknown>) => async () => {
    if (!actionable || !active) return;
    try {
      await action(active);
    } catch (e) {
      flash((e as Error).message);
    }
  };

  const openWindow = async (path: string) => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    try {
      const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
      const label = `note-${Date.now()}`;
      new WebviewWindow(label, {
        url: `/?note=${encodeURIComponent(path)}&detached=1`,
        title: basename(path),
        width: 980,
        height: 760,
        center: true,
      });
    } catch (error) {
      flash((error as Error).message);
    }
  };

  /** `id` is a note's path, or "path#heading-id". */
  const toggleBookmark = (id: string) => {
    setBookmarks((previous) => {
      const next = new Set(previous);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
    flash(bookmarks.has(id) ? "Bookmark removed" : "Bookmarked");
  };

  const exportPdf = async (path: string) => {
    await settleDraft();
    const r = await api.vaultExportPdf(path);
    flash(`Exported PDF: ${r.pdf}`);
    const rel = `StudyCopilot/Exports/${stripExt(basename(path))}.pdf`;
    api.vaultOpenExternal(rel).catch(() => {});
  };

  /** The note a [[link]] in the open note leads to, without asking the server. */
  const resolveLink = (target: string) => {
    const name = target.split("#")[0].replace(/^\.\//, "");
    const known = linkMap[name.toLowerCase()];
    if (known) return known;
    const file = withExtension(name);
    return (findNode(tree, file) ?? findNode(tree, folderOf(note?.path) + file))?.path ?? null;
  };

  /** Do several notes share this name? (Then a link needs the folder.) */
  const isAmbiguous = (name: string) => {
    let seen = 0;
    const count = (node: TreeNode) => {
      if (node.type === "file" && stripExt(node.name).toLowerCase() === name.toLowerCase()) seen += 1;
      node.children?.forEach(count);
    };
    if (tree) count(tree);
    return seen > 1;
  };

  const actions: NoteActions = {
    save: () => void save(),
    translate: () => void translateWholeNote(),
    format: () => void format.open(),
    toggleAlign: () => setAlign((a) => (a === "center" ? "left" : "center")),
    setZoom: setReadingZoom,
    changeView: (mode) => void changeView(mode),
    toggleBacklinksInDocument: () => setBacklinksInDocument((value) => !value),
    reviewMentions: () => review.start(note?.name ?? ""),
    split: openSplit,
    openNewWindow: () => void (active && openWindow(active)),
    rename: onActive((current) => renamePath(current, "file")),
    toggleBookmark: () => active && toggleBookmark(active),
    merge: async () => {
      if (!active) return;
      const source = window.prompt("Vault-relative note to merge into this note:");
      if (!source) return;
      const deleteSource = window.confirm(
        "Delete the source note after merging?\nChoose Cancel to keep both notes.",
      );
      try {
        await api.vaultMerge(active, source, deleteSource);
        await reload(active);
        await refreshTree();
        flash("Notes merged");
      } catch (error) {
        flash((error as Error).message);
      }
    },
    addProperty: async () => {
      if (!active) return;
      const key = window.prompt("Property name:");
      if (!key) return;
      const value = window.prompt(`Value for ${key}:`, "") ?? "";
      try {
        await api.vaultSetProperty(active, key, value);
        await reload(active);
        flash(`Property “${key}” saved`);
      } catch (error) {
        flash((error as Error).message);
      }
    },
    exportPdf: onActive(exportPdf),
    find: (mode) => findReplace.setMode(mode),
    copyPath: () => void (actionable && active && copyText(active, "Path copied")),
    versionHistory: () => void history.open(),
    localGraph: () => setShowLocalGraph(true),
    openExternal: onActive((current) => api.vaultOpenExternal(current)),
    revealInSystem: onActive((current) => api.vaultReveal(current)),
    revealInTree: () => reveal(),
    remove: onActive(deletePath),
  };

  // ---- Right-click menus ------------------------------------------------------------
  const app = useAppActions();
  const menus = createNoteMenus(
    {
      tabs,
      openPath: actionable ? active : null,
      viewMode,
      sortDir,
      allExpanded,
      desktop: "__TAURI_INTERNALS__" in window,
      actions,
      open: openInTab,
      openWindow: (path) => void openWindow(path),
      split: openSplit,
      closeSplit,
      newTab: openNewTab,
      closeTabs,
      newNote: (folder) => void newNote(folder),
      newFolder: (folder) => void newFolder(folder),
      importMaterials: (folder) => void importLectureMaterials(folder),
      rename: (path, type) => void renamePath(path, type),
      move: (path, type) => setMoving({ path, type }),
      duplicate: (path) => void duplicatePath(path),
      exportPdf: (path) => void exportPdf(path).catch((e) => flash((e as Error).message)),
      remove: (path) => void deletePath(path),
      linkIntoOpenNote: (path) =>
        void addLinksToCurrentNote([path]).catch((e) => flash((e as Error).message)),
      isBookmarked: (id) => bookmarks.has(id),
      toggleBookmark,
      linkTo: (path, heading) => {
        const name = stripExt(basename(path));
        const link = isAmbiguous(name) ? `[[${stripExt(path)}|${name}]]` : wikilink(path);
        return heading ? link.replace(/(?=\||\]\]$)/, () => `#${heading}`) : link;
      },
      resolveLink,
      followLink: (target, newTab) => void openLinkedNote(target, newTab),
      expandInside: (folder, open) => {
        const node = findNode(tree, folder);
        const inside = node ? [folder, ...collectFolders(node)] : [folder];
        setExpanded((previous) => {
          const next = new Set(previous);
          inside.forEach((path) => (open ? next.add(path) : next.delete(path)));
          return next;
        });
      },
      toggleExpandAll,
      setSort: setSortDir,
      revealInTree: reveal,
      organize: organizer.open,
    },
    app,
  );

  const showToc = tocOpen && !!note;
  const paneProps = {
    split,
    align,
    readingZoom,
    rendered,
    components,
    inlineTranslation,
    editing: paneEditing,
    translation,
    backlinksInDocument,
    onOpenBacklink: (p: string) => openInTab(p, false),
    onNewSplitTab: newSplitTab,
    menus,
  };

  return (
    // (React 18 doesn't know `inert` yet, so it goes in as a plain attribute.)
    <div className="workspace" {...(held ? { inert: "" } : {})}>
      <FileTree
        tree={tree}
        open={treeOpen}
        width={treeWidth}
        active={active}
        expanded={expanded}
        sortDir={sortDir}
        allExpanded={allExpanded}
        bookmarks={bookmarks}
        organizing={organizer.busy}
        dragTarget={treeDrag.drag?.target ?? null}
        activeRowRef={activeRowRef}
        onToggle={toggleFolder}
        onOpen={openInTab}
        menus={menus}
        onDragGesture={treeDrag.start}
        onDropToRoot={(source) => void movePathToFolder(source, "")}
        onNewNote={() => void newNote()}
        onNewFolder={() => void newFolder()}
        onImportLectures={() => void importLectureMaterials()}
        onToggleSort={() => setSortDir((d) => (d === "asc" ? "desc" : "asc"))}
        onReveal={() => reveal()}
        onToggleExpandAll={toggleExpandAll}
        onOpenBookmark={openBookmark}
        onOrganize={organizer.open}
      />

      {moving && (
        <FolderPicker
          moving={moving}
          folders={allFolders}
          onPick={(folder) => void movePathToFolder(moving.path, folder)}
          onClose={() => setMoving(null)}
        />
      )}
      <TranslationTooltip tooltip={translation.tooltip} />
      <OrganizerDialog organizer={organizer} />
      <BacklinkReviewDialog review={review} onOpenNote={(p) => openInTab(p, true)} />
      <VersionHistoryDialog history={history} path={active} />
      <FormatPreviewDialog format={format} />
      {treeOpen && (
        <div className="resizer" onMouseDown={(e) => startResize(e, "tree")} />
      )}
      {treeDrag.drag && (
        <div
          className={`drag-ghost ${treeDrag.drag.overNote ? "linking" : ""}`}
          style={{ left: treeDrag.drag.x + 14, top: treeDrag.drag.y + 14 }}
        >
          {basename(treeDrag.drag.path)}
        </div>
      )}

      <div className="ws-main">
        <TabBar
          tabs={tabs}
          active={active}
          onSelect={setActive}
          onClose={closeTab}
          onNewTab={openNewTab}
          note={note}
          actionable={actionable}
          dirty={dirty}
          saving={saving}
          translating={wholeNoteTranslating}
          formatting={format.busy}
          align={align}
          readingZoom={readingZoom}
          viewMode={viewMode}
          backlinksInDocument={backlinksInDocument}
          bookmarked={!!active && bookmarks.has(active)}
          actions={actions}
          menus={menus}
          split={split}
          splitNote={splitNote}
          onCloseSplit={closeSplit}
          onNewSplitTab={newSplitTab}
        />
        <FindBar findReplace={findReplace} />

        <div className={`ws-content ${dropActive ? "drop-active" : ""}`}>
          {wholeNoteTranslating && (
            <div className="note-banner">Translating note into a new Chinese Markdown file...</div>
          )}
          {banner && <div className="note-banner">{banner}</div>}
          {error && <div className="warn-banner">{error}</div>}
          {dropActive && (
            <div className="drop-overlay">
              Drop files to import them into {currentFolder || "the vault"}
            </div>
          )}
          {isNewTab(active) ? (
            <NewTabPicker onPick={pickInNewTab} onContext={menus.listed} />
          ) : !note ? (
            <div className="muted">Select a note from the tree, or press + for a new tab.</div>
          ) : (
            <div className={`note-panes ${split ? `split-${split}` : ""}`}>
              <NotePane note={note} primary {...paneProps} />
              {split && splitNote && (
                <>
                  <div className="pane-divider" />
                  <NotePane note={splitNote} primary={false} onClose={closeSplit} {...paneProps} />
                </>
              )}
              {split && !splitNote && (
                <>
                  <div className="pane-divider" />
                  <div className="pane-group">
                    {split !== "right" && <div className="pane-tabbar">
                      <div className="pane-tab newtab active">New tab</div>
                      <button className="tab-close icon-btn" title="Close split" onClick={closeSplit}>×</button>
                    </div>}
                    <div className="note-pane">
                      <NewTabPicker onPick={(selected) => setSplitPath(selected)} onContext={menus.listed} />
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {showToc && (
        <div className="resizer" onMouseDown={(e) => startResize(e, "toc")} />
      )}
      <OutlinePanel
        open={showToc}
        width={tocWidth}
        note={note}
        mentions={mentions}
        onOpen={openInTab}
        onLinkMention={(group, m) => void linkUnlinkedMention(group, m)}
        menus={menus}
      />
      {showLocalGraph && active && (
        <Suspense fallback={null}>
          <LocalGraph
            path={active}
            title={stripExt(basename(active))}
            onOpen={(p) => {
              openInTab(p, true);
              setShowLocalGraph(false);
            }}
            onContext={menus.listed}
            onClose={() => setShowLocalGraph(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
