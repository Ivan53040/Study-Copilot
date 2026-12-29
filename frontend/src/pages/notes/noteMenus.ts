// The right-click menus of the notes workspace: tree rows, tabs, the note
// itself, its links and headings, the outline, mentions and bookmarks. Notes.tsx
// supplies what they can do (NoteOps); this file decides what each one offers.

import { openContextMenu, type MenuItems } from "../../contextMenu";
import { contentItems, copyPathItems, revealItem, systemItems, type AppActions } from "../../menus";
import { stripFrontmatter } from "../../markdown";
import { copyText } from "../../toast";
import type { NoteHeading, VaultNote } from "../../types";
import { isNewTab } from "./paths";
import type { NoteActions, ViewMode } from "./TabBar";

export type ItemType = "file" | "folder";

/** What can be done to any note or folder, open or not. */
export interface NoteOps {
  tabs: string[];
  /** The note in the active tab. */
  openPath: string | null;
  viewMode: ViewMode;
  sortDir: "asc" | "desc";
  allExpanded: boolean;
  desktop: boolean;
  actions: NoteActions;
  open: (path: string, newTab: boolean) => void;
  openWindow: (path: string) => void;
  split: (direction: "right" | "down", path: string) => void;
  closeSplit: () => void;
  newTab: () => void;
  closeTabs: (gone: (tab: string) => boolean) => void;
  newNote: (folder: string) => void;
  newFolder: (folder: string) => void;
  importMaterials: (folder?: string) => void;
  rename: (path: string, type: ItemType) => void;
  move: (path: string, type: ItemType) => void;
  duplicate: (path: string) => void;
  exportPdf: (path: string) => void;
  remove: (path: string) => void;
  /** Add a link to `path` at the end of the open note. */
  linkIntoOpenNote: (path: string) => void;
  /** Bookmarks are note paths, or "path#heading-id". */
  isBookmarked: (id: string) => boolean;
  toggleBookmark: (id: string) => void;
  /** `[[Name]]`, with the folder when several notes share the name. */
  linkTo: (path: string, heading?: string) => string;
  /** The note a [[link]] in the open note leads to; null if there is none yet. */
  resolveLink: (target: string) => string | null;
  followLink: (target: string, newTab: boolean) => void;
  expandInside: (folder: string, open: boolean) => void;
  toggleExpandAll: () => void;
  setSort: (dir: "asc" | "desc") => void;
  revealInTree: (path: string) => void;
  organize: () => void;
}

export type NoteMenus = ReturnType<typeof createNoteMenus>;

export function createNoteMenus(ops: NoteOps, app: AppActions) {
  const openItems = (path: string): MenuItems => [
    { label: "Open", icon: "file-text", run: () => ops.open(path, false) },
    { label: "Open in new tab", icon: "plus", run: () => ops.open(path, true) },
    ...besideItems(path),
  ];
  const besideItems = (path: string): MenuItems => [
    { label: "Open to the right", icon: "panel-right", run: () => ops.split("right", path) },
    ops.desktop && { label: "Open in new window", icon: "external-link", run: () => ops.openWindow(path) },
  ];
  const copyItems = (path: string) => copyPathItems(path, ops.linkTo(path));
  const bookmarkItem = (id: string, label = "Bookmark") => ({
    label: ops.isBookmarked(id) ? "Remove bookmark" : label,
    icon: "book",
    run: () => ops.toggleBookmark(id),
  });
  const moveItems = (path: string, type: ItemType): MenuItems => [
    { label: "Rename…", icon: "pencil", run: () => ops.rename(path, type) },
    { label: "Move to…", icon: "folder", run: () => ops.move(path, type) },
  ];
  const headingItems = (path: string, heading: { slug: string; text: string }): MenuItems => [
    {
      label: "Copy link to heading",
      icon: "graph",
      run: () => void copyText(ops.linkTo(path, heading.text), "Link copied"),
    },
    bookmarkItem(`${path}#${heading.slug}`, "Bookmark heading"),
  ];

  /** A [[link]] in the open note, by the name written in it. */
  const linkItems = (target: string): MenuItems => {
    const path = ops.resolveLink(target);
    if (path) {
      return [
        { label: "Open", icon: "file-text", run: () => ops.followLink(target, false) },
        { label: "Open in new tab", icon: "plus", run: () => ops.followLink(target, true) },
        ...besideItems(path),
        "-",
        ...copyItems(path),
        revealItem(path),
      ];
    }
    const name = target.split("#")[0];
    const isFile = /\.(?!md$|markdown$|txt$)[a-z0-9]{1,6}$/i.test(name);
    return [
      isFile
        ? { label: "Open in default app", icon: "external-link", run: () => ops.followLink(target, true) }
        : { label: `Create “${name}”`, icon: "file-plus", run: () => ops.followLink(target, true) },
      { label: "Copy link", icon: "graph", run: () => void copyText(`[[${target}]]`, "Link copied") },
    ];
  };
  /** The open note as a whole. */
  const noteItems = (note: VaultNote): MenuItems => {
    const { actions, viewMode } = ops;
    return [
      viewMode !== "read" && { label: "Reading view", icon: "book", run: () => actions.changeView("read") },
      viewMode !== "edit" && { label: "Edit note", icon: "pencil", run: () => actions.changeView("edit") },
      viewMode !== "source" && {
        label: "Source code view",
        icon: "code",
        run: () => actions.changeView("source"),
      },
      { label: "Find…", icon: "search", run: () => actions.find("find") },
      "-",
      { label: "Split right", icon: "panel-right", run: () => ops.split("right", note.path) },
      { label: "Split down", icon: "panel-left", run: () => ops.split("down", note.path) },
      ops.desktop && { label: "Open in new window", icon: "external-link", run: () => ops.openWindow(note.path) },
      "-",
      bookmarkItem(note.path),
      ...copyItems(note.path),
      {
        label: "Copy whole note",
        icon: "copy",
        run: () => void copyText(stripFrontmatter(note.content).trim(), "Note copied"),
      },
      "-",
      { label: "Create translated Chinese note", icon: "languages", run: actions.translate },
      { label: "AI format document", icon: "sparkles", run: actions.format },
      { label: "Export to PDF…", icon: "download", run: () => ops.exportPdf(note.path) },
      "-",
      { label: "Version history", icon: "clock", run: actions.versionHistory },
      { label: "Local graph", icon: "graph", run: actions.localGraph },
      { label: "Reveal file in navigation", icon: "folder", run: () => ops.revealInTree(note.path) },
    ];
  };

  return {
    /** A note in the tree. */
    file(event: React.MouseEvent, path: string) {
      openContextMenu(event, [
        ...openItems(path),
        "-",
        bookmarkItem(path),
        ops.openPath && ops.openPath !== path && {
          label: "Add link to the open note",
          icon: "plus",
          run: () => ops.linkIntoOpenNote(path),
        },
        ...copyItems(path),
        "-",
        { label: "Duplicate note", icon: "copy", run: () => ops.duplicate(path) },
        ...moveItems(path, "file"),
        { label: "Export to PDF…", icon: "download", run: () => ops.exportPdf(path) },
        "-",
        ...systemItems(path),
        "-",
        { label: "Delete file", icon: "trash", danger: true, run: () => ops.remove(path) },
      ]);
    },

    folder(event: React.MouseEvent, path: string) {
      openContextMenu(event, [
        { label: "New note here…", icon: "file-plus", run: () => ops.newNote(path) },
        { label: "New folder here…", icon: "folder-plus", run: () => ops.newFolder(path) },
        ops.desktop && {
          label: "Add lecture materials here…",
          icon: "upload",
          run: () => ops.importMaterials(path),
        },
        "-",
        { label: "Expand everything inside", icon: "expand", run: () => ops.expandInside(path, true) },
        { label: "Collapse everything inside", icon: "collapse", run: () => ops.expandInside(path, false) },
        "-",
        { label: "Copy path", icon: "copy", run: () => void copyText(path, "Path copied") },
        revealItem(path),
        "-",
        ...moveItems(path, "folder"),
        "-",
        { label: "Delete folder", icon: "trash", danger: true, run: () => ops.remove(path) },
      ]);
    },

    /** The tree's toolbar and empty space. */
    tree(event: React.MouseEvent) {
      openContextMenu(event, [
        { label: "New note…", icon: "file-plus", run: () => ops.newNote("") },
        { label: "New folder…", icon: "folder-plus", run: () => ops.newFolder("") },
        ops.desktop && { label: "Add lecture materials…", icon: "upload", run: () => ops.importMaterials() },
        "-",
        {
          label: "Sort by",
          icon: "sort",
          items: [
            { label: "Name, A to Z", checked: ops.sortDir === "asc", run: () => ops.setSort("asc") },
            { label: "Name, Z to A", checked: ops.sortDir === "desc", run: () => ops.setSort("desc") },
          ],
        },
        {
          label: ops.allExpanded ? "Collapse all" : "Expand all",
          icon: ops.allExpanded ? "collapse" : "expand",
          run: ops.toggleExpandAll,
        },
        ops.openPath && {
          label: "Reveal current note",
          icon: "reveal",
          run: () => ops.revealInTree(ops.openPath!),
        },
        "-",
        { label: "AI organize vault…", icon: "sparkles", run: ops.organize },
        { ...revealItem(""), label: "Show vault in system explorer" },
      ]);
    },

    tab(event: React.MouseEvent, id: string) {
      const index = ops.tabs.indexOf(id);
      const isNote = !isNewTab(id);
      openContextMenu(event, [
        { label: "Close", icon: "x", run: () => ops.closeTabs((tab) => tab === id) },
        {
          label: "Close other tabs",
          disabled: ops.tabs.length < 2,
          run: () => ops.closeTabs((tab) => tab !== id),
        },
        {
          label: "Close tabs to the right",
          disabled: index === ops.tabs.length - 1,
          run: () => {
            const right = new Set(ops.tabs.slice(index + 1));
            ops.closeTabs((tab) => right.has(tab));
          },
        },
        { label: "Close all tabs", run: () => ops.closeTabs(() => true) },
        "-",
        ...(isNote
          ? ([
              { label: "Split right", icon: "panel-right", run: () => ops.split("right", id) },
              { label: "Split down", icon: "panel-left", run: () => ops.split("down", id) },
              ops.desktop && { label: "Open in new window", icon: "external-link", run: () => ops.openWindow(id) },
              "-",
              bookmarkItem(id),
              ...copyItems(id),
              "-",
              ...moveItems(id, "file"),
              { label: "Reveal file in navigation", icon: "folder", run: () => ops.revealInTree(id) },
              revealItem(id),
            ] satisfies MenuItems)
          : []),
      ]);
    },

    /** The empty part of the tab bar. */
    tabStrip(event: React.MouseEvent) {
      openContextMenu(event, [
        { label: "New tab", icon: "plus", run: ops.newTab },
        {
          label: "Close all tabs",
          icon: "x",
          disabled: !ops.tabs.length,
          run: () => ops.closeTabs(() => true),
        },
      ]);
    },

    /** The tab of the second pane. */
    splitTab(event: React.MouseEvent, path: string | null) {
      openContextMenu(event, [
        { label: "Close split", icon: "x", run: ops.closeSplit },
        path && { label: "Open in main pane", icon: "file-text", run: () => ops.open(path, true) },
        "-",
        ...(path ? copyItems(path) : []),
      ]);
    },

    /** Anywhere in a note pane: what is under the pointer first, then the note. */
    pane(event: React.MouseEvent, note: VaultNote, primary: boolean) {
      const target = event.target as Element;
      const { items, only } = contentItems(event, app);
      const link = target.closest<HTMLElement>("[data-note-link]")?.dataset.noteLink;
      if (only || link) {
        openContextMenu(event, [...items, "-", ...(link ? linkItems(link) : [])]);
        return;
      }
      const slug = primary && target.closest(".md :is(h1, h2, h3, h4, h5, h6)")?.id;
      const heading = slug && note.headings.find((item) => item.slug === slug);
      openContextMenu(event, [
        ...items,
        ...(heading ? headingItems(note.path, heading) : []),
        "-",
        ...(primary
          ? noteItems(note)
          : ([
              { label: "Open in main pane", icon: "file-text", run: () => ops.open(note.path, true) },
              { label: "Close split", icon: "x", run: ops.closeSplit },
              "-",
              ...copyItems(note.path),
            ] satisfies MenuItems)),
      ]);
    },

    /** A heading in the outline. */
    heading(event: React.MouseEvent, path: string, heading: NoteHeading) {
      openContextMenu(event, [
        {
          label: "Go to heading",
          icon: "reveal",
          disabled: ops.viewMode !== "read",
          run: () => document.getElementById(heading.slug)?.scrollIntoView({ behavior: "smooth" }),
        },
        "-",
        ...headingItems(path, heading),
      ]);
    },

    /** A note listed somewhere else: mentions, backlinks, graph, the new-tab picker. */
    listed(event: React.MouseEvent, path: string, first: MenuItems = []) {
      openContextMenu(event, [
        ...first,
        "-",
        ...openItems(path),
        "-",
        ...copyItems(path),
        revealItem(path),
      ]);
    },

    bookmark(event: React.MouseEvent, id: string, open: () => void) {
      const path = id.split("#", 1)[0];
      openContextMenu(event, [
        { label: "Open", icon: "file-text", run: open },
        { label: "Open to the right", icon: "panel-right", run: () => ops.split("right", path) },
        "-",
        ...copyItems(path),
        "-",
        {
          label: "Remove bookmark",
          icon: "trash",
          danger: true,
          run: () => ops.toggleBookmark(id),
        },
      ]);
    },
  };
}
