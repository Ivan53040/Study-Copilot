import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

// Right-click menus. The notes these tests change are their own ("Menu lab"),
// removed at the end, so the other specs see the fixture vault as it was.
// Never picked here: "Open in default app" / "Show in system explorer" (they
// start real programs on the machine running the tests).

const errors = new WeakMap<Page, string[]>();

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test.beforeEach(async ({ page }) => {
  const list: string[] = [];
  errors.set(page, list);
  page.on("pageerror", (error) => list.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") list.push(message.text());
  });
});

test.afterEach(async ({ page }) => {
  expect(errors.get(page) ?? [], "no errors in the browser console").toEqual([]);
});

const menu = (page: Page) => page.locator(".ctx-menu").first();
const item = (page: Page, name: string | RegExp) =>
  page.locator(".ctx-item").filter({ has: page.locator(".ctx-label", { hasText: name }) });
const exactly = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

async function pick(page: Page, target: Locator, ...path: string[]) {
  await target.click({ button: "right" });
  for (const name of path) await item(page, exactly(name)).click();
}
// Windows gives copied lines back with \r\n.
const clipboard = (page: Page) =>
  page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n"));
const labels = (page: Page) => menu(page).locator(".ctx-label").allInnerTexts();

const row = (page: Page, name: string) =>
  page.locator(".ws-tree .tree-row", { hasText: new RegExp(`^[▾▸]?\\s*${name}$`) });
const tab = (page: Page, name: string) =>
  page.locator(".primary-tab-strip .tab", { hasText: new RegExp(`^${name}\\s*✕$`) });
const heading = (page: Page) => page.locator(".note-pane .md h1").first();
// The server drops idle connections after a few seconds; a request that meets
// one being closed is sent again.
const again = { maxRetries: 2 };
const save = (page: Page, path: string, content: string) =>
  page.request.put("/vault/note", { data: { path, content }, ...again });
const read = async (page: Page, path: string) => {
  const response = await page.request.get(`/vault/note?path=${encodeURIComponent(path)}&links=false`, again);
  return response.ok() ? ((await response.json()).content as string) : null;
};

async function openNotes(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await expect(page.locator(".ws-tree .tree-row").first()).toBeVisible();
}

/** Would the browser show its own menu here? */
async function isNative(page: Page, target: Locator, modifiers: "Shift"[] = []) {
  await page.evaluate(() => {
    window.addEventListener(
      "contextmenu",
      (event) => ((window as unknown as { native: boolean }).native = !event.defaultPrevented),
      { once: true },
    );
  });
  await target.click({ button: "right", modifiers });
  return page.evaluate(() => (window as unknown as { native?: boolean }).native ?? false);
}

test("every page has a menu; text fields keep the browser's", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".greeting")).toBeVisible();

  expect(await isNative(page, page.locator(".composer textarea"))).toBe(true);
  expect(await isNative(page, page.locator(".greeting"), ["Shift"])).toBe(true);
  await expect(menu(page)).toHaveCount(0);

  await page.locator(".greeting").click({ button: "right" });
  expect(await labels(page)).toEqual(["New chat", "Search…", "Sidebar", "Reload", "Settings"]);
  // Another right-click moves the menu; a left click only closes it.
  await page.getByRole("button", { name: "Today", exact: true }).click({ button: "right" });
  await expect(item(page, "Open Today")).toBeVisible();
  await expect(menu(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Quiz", exact: true }).click({ force: true });
  await expect(menu(page)).toHaveCount(0);
  await expect(page.locator(".greeting")).toBeVisible();

  // Keyboard: arrows, first letter, Enter, Escape.
  await page.locator(".greeting").click({ button: "right" });
  await page.keyboard.press("ArrowDown");
  await expect(item(page, "New chat")).toBeFocused();
  await page.keyboard.press("End");
  await expect(item(page, "Settings")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await page.locator(".greeting").click({ button: "right" });
  await page.keyboard.press("s");
  await expect(item(page, "Search…")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByPlaceholder("Search notes, chats and pages…")).toBeFocused();
  await page.keyboard.press("Escape");

  // The other pages: a menu wherever there is nothing more specific.
  for (const name of [
    "Today", "Notes", "Lecture materials", "Voice notes", "Wiki", "Quiz", "Daily plan",
    "Progress", "Past papers", "Source search", "Generate", "Library",
  ]) {
    await page.getByRole("button", { name, exact: true }).click();
    await expect(page.locator(".page-loading")).toHaveCount(0);
    const main = (await page.locator("main").boundingBox())!;
    await page.mouse.click(main.x + main.width - 14, main.y + main.height - 14, { button: "right" });
    await expect(menu(page), name).toBeVisible();
    // Opened in the corner, it still fits in the window.
    const box = (await menu(page).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(1280);
    expect(box.y + box.height).toBeLessThanOrEqual(820);
    expect(await labels(page), name).toContain("Settings");
    await page.keyboard.press("Escape");
  }
});

test("chats: sidebar, title, answers, sources and selected text", async ({ page }) => {
  await page.goto("/");
  const box = page.locator(".composer textarea").first();
  await box.fill("What is calibrated trust?");
  await box.press("Enter");
  const answer = page.locator(".turn-assistant").last();
  await expect(answer.locator(".turn-actions")).toBeVisible({ timeout: 30_000 });

  await pick(page, answer.locator(".md p").last(), "Copy answer");
  await expect(page.locator(".toast")).toHaveText("Answer copied");
  expect(await clipboard(page)).toContain("Calibrated trust means");
  expect(await clipboard(page)).not.toContain("[S1]");
  await pick(page, answer.locator(".md p").last(), "Copy answer with sources");
  await expect.poll(() => clipboard(page)).toContain("[S1] Trust Calibration");

  await answer.locator(".md p").first().click({ button: "right" });
  expect(await labels(page)).toEqual([
    "Copy answer", "Copy answer with sources", "Regenerate answer", "Quiz me on this answer",
  ]);
  await page.keyboard.press("Escape");

  // Selected text: only what can be done with it; "Ask in chat" quotes it.
  await answer.locator(".md strong").first().dblclick();
  await answer.locator(".md strong").first().click({ button: "right" });
  expect((await labels(page))[0]).toBe("Copy");
  await expect(item(page, "Copy answer")).toHaveCount(0);
  await item(page, "Ask in chat").click();
  await expect(box).toHaveValue(/^> \w+\s*\n\n$/);
  await expect(box).toBeFocused();
  await box.fill("");

  // Your own message.
  await pick(page, page.locator(".turn-user"), "Copy message");
  await expect.poll(() => clipboard(page)).toBe("What is calibrated trust?");
  await pick(page, page.locator(".turn-user"), "Edit message");
  await expect(page.getByLabel("Edit your message")).toBeFocused();
  await page.keyboard.press("Escape");

  // The chat in the sidebar: the ⋮ button and right-click show the same menu.
  const recent = page.locator(".sb-recent", { hasText: "What is calibrated trust?" }).first();
  await recent.click({ button: "right" });
  const fromRightClick = await labels(page);
  expect(fromRightClick).toEqual(["Open", "Open in side panel", "Rename", "Copy conversation", "Delete"]);
  await page.keyboard.press("Escape");
  await recent.hover();
  await recent.locator(".sb-item-menu").click();
  expect(await labels(page)).toEqual(fromRightClick);
  await item(page, "Rename").click();
  await page.locator(".sb-rename").fill("Menu chat");
  await page.keyboard.press("Enter");
  const renamed = page.locator(".sb-recent", { hasText: "Menu chat" });
  await pick(page, renamed, "Copy conversation");
  await expect(page.locator(".toast")).toHaveText("Conversation copied");
  expect(await clipboard(page)).toMatch(/^# Menu chat\n\n\*\*You:\*\* What is calibrated trust\?\n\n\*\*Study Copilot:\*\*/);
  await page.locator(".header-title-btn").click({ button: "right" });
  await expect(item(page, "Rename")).toBeVisible();
  await page.keyboard.press("Escape");

  // Next to the notes, then a source opened from there.
  await pick(page, renamed, "Open in side panel");
  const dock = page.locator(".chat-dock");
  await expect(dock.locator(".turn-user")).toHaveText("What is calibrated trust?");
  await pick(page, dock.locator(".source-card").first(), "Open in Notes");
  await expect(heading(page)).toHaveText("Trust Calibration");

  page.once("dialog", (dialog) => void dialog.accept());
  await pick(page, renamed, "Delete");
  await expect(renamed).toHaveCount(0);
  await expect(dock.locator(".turn-user")).toHaveCount(0);
});

test("file tree: new, rename, move, bookmark; nothing gets lost", async ({ page }) => {
  await save(page, "Menu lab/One.md", "# One\n\nSee [[Menu lab/Two|the second]] and [[Two]].\n");
  await save(page, "Menu lab/Two.md", "# Two\n\n## Part A\n\nText.\n");
  await openNotes(page);

  // A note made in the folder that was clicked.
  page.once("dialog", (dialog) => void dialog.accept("Three"));
  await pick(page, row(page, "Menu lab"), "New note here…");
  await expect(heading(page)).toHaveText("Three");
  expect(await read(page, "Menu lab/Three.md")).toContain("# Three");

  // The same name again opens the note instead of emptying it.
  page.once("dialog", (dialog) => void dialog.accept("one"));
  await pick(page, row(page, "Menu lab"), "New note here…");
  await expect(heading(page)).toHaveText("One");
  await expect(page.locator(".note-banner")).toContainText("already exists");
  expect(await read(page, "Menu lab/One.md")).toContain("the second");

  // Rename the folder: open tabs, bookmarks and links follow.
  await pick(page, row(page, "Two"), "Bookmark");
  page.once("dialog", (dialog) => void dialog.accept("Menu lab 2"));
  await pick(page, row(page, "Menu lab"), "Rename…");
  await expect(row(page, "Menu lab 2")).toBeVisible();
  await expect(page.locator(".tab.active")).toHaveAttribute("title", "Menu lab 2/One.md");
  await expect(page.locator(".note-pane")).toContainText("Menu lab 2/One.md");
  expect(await read(page, "Menu lab 2/One.md")).toContain("[[Menu lab 2/Two|the second]] and [[Two]]");
  await page.getByTitle("Bookmarks").click();
  await page.locator(".bookmark-menu .more-item", { hasText: "Two" }).click({ button: "right" });
  await item(page, "Open").first().click();
  await expect(heading(page)).toHaveText("Two");
  await page.getByTitle("Bookmarks").click();
  await pick(page, page.locator(".bookmark-menu .more-item", { hasText: "Two" }), "Remove bookmark");
  await expect(page.locator(".bookmark-menu")).toContainText("No bookmarked notes yet.");
  await page.locator(".menu-backdrop").click();

  // Rename right after typing: the text is kept and the old file stays gone.
  await page.getByTitle("Source code view").click();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("Unsaved words.");
  page.once("dialog", (dialog) => void dialog.accept("Second"));
  await pick(page, tab(page, "Two"), "Rename…");
  await expect(tab(page, "Second")).toBeVisible();
  await expect.poll(() => read(page, "Menu lab 2/Second.md")).toContain("Unsaved words.");
  await page.waitForTimeout(1500); // longer than the autosave delay
  const tree = JSON.stringify(await (await page.request.get("/vault/tree", again)).json());
  expect(tree).not.toContain("Menu lab 2/Two.md");
  expect(await read(page, "Menu lab 2/One.md")).toContain("[[Second]]");

  // Move to… finds the folder by typing.
  await pick(page, row(page, "Three"), "Move to…");
  await page.getByPlaceholder("Move “Three.md” to…").fill("inb");
  await expect(page.locator(".qo-results .popover-item")).toHaveText(["Inbox"]);
  await page.keyboard.press("Enter");
  await expect(tab(page, "Three")).toHaveAttribute("title", "Inbox/Three.md");
  expect(await read(page, "Inbox/Three.md")).toContain("# Three");

  // Empty space: sorting, in a submenu that also works from the keyboard.
  await page.locator(".tree-toolbar").click({ button: "right" });
  await page.keyboard.press("s");
  await expect(item(page, "Sort by")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(item(page, "Name, A to Z")).toBeFocused();
  await expect(item(page, "Name, A to Z")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(page.locator(".tree-folder").first()).toContainText("StudyCopilot");

  page.on("dialog", (dialog) => void dialog.accept());
  await pick(page, row(page, "Three"), "Delete file");
  await expect(row(page, "Three")).toHaveCount(0);
  await pick(page, row(page, "Menu lab 2"), "Delete folder");
  await expect(row(page, "Menu lab 2")).toHaveCount(0);
  await expect(page.locator(".primary-tab-strip .tab")).toHaveCount(0);
});

test("tabs and the open note: links, headings, selection, splits", async ({ page }) => {
  await openNotes(page);
  for (const name of ["Inbox", "Ideas", "Welcome", "Reading list"]) {
    await row(page, name).click({ modifiers: name === "Inbox" ? [] : ["Control"] });
  }
  const tabs = page.locator(".primary-tab-strip .tab .tab-label");
  await expect(tabs).toHaveText(["Ideas", "Welcome", "Reading list"]);
  await pick(page, tab(page, "Welcome"), "Close tabs to the right");
  await expect(tabs).toHaveText(["Ideas", "Welcome"]);
  await expect(page.locator(".tab.active")).toContainText("Welcome");
  await pick(page, tab(page, "Ideas"), "Close other tabs");
  await expect(tabs).toHaveText(["Ideas"]);
  await expect(page.locator(".tab.active")).toContainText("Ideas");
  await pick(page, tab(page, "Ideas"), "Close all tabs");
  await expect(tabs).toHaveCount(0);

  await row(page, "DECO7250 - Human-Computer Interaction").click();
  await row(page, "Week 05").click();
  await row(page, "Trust Calibration").click();
  await expect(heading(page)).toHaveText("Trust Calibration");
  const note = page.locator(".note-pane").first();

  // A [[link]].
  const link = note.locator(".wikilink", { hasText: "Explainable AI" });
  await pick(page, link, "Copy link");
  await expect.poll(() => clipboard(page)).toBe("[[Explainable AI]]");
  await pick(page, link, "Open to the right");
  await expect(page.locator(".right-split-tab-strip")).toContainText("Explainable AI");
  await expect(heading(page)).toHaveText("Trust Calibration");
  await pick(page, page.locator(".right-split-tab-strip .tab"), "Close split");
  await expect(page.locator(".note-panes .note-pane")).toHaveCount(1);

  // A heading, in the text and in the outline.
  await pick(page, note.locator("h2", { hasText: "Why it matters" }), "Copy link to heading");
  await expect.poll(() => clipboard(page)).toBe("[[Trust Calibration#Why it matters]]");
  await pick(page, page.locator(".toc-item", { hasText: "Why it matters" }), "Bookmark heading");
  await expect(page.locator(".note-banner")).toContainText("Bookmarked");
  await pick(page, page.locator(".toc-item", { hasText: "Why it matters" }), "Remove bookmark");
  await expect(page.locator(".note-banner")).toContainText("Bookmark removed");

  // Selected words: translate next to them.
  const word = note.locator(".md p").first();
  await word.dblclick({ position: { x: 12, y: 8 } });
  await word.click({ button: "right", position: { x: 12, y: 8 } });
  expect((await labels(page)).slice(0, 3)).toEqual(["Copy", "Translate to Traditional Chinese", "Ask in chat"]);
  await item(page, "Translate to Traditional Chinese").click();
  await expect(page.locator(".translation-popup.ready, .translation-popup.error")).toBeVisible({ timeout: 20_000 });
  await page.locator(".translation-popup").getByTitle("Close").click();

  // The text itself: the note's own actions.
  await page.locator(".note-pane .page-title").click({ button: "right" });
  const actions = await labels(page);
  for (const name of ["Edit note", "Find…", "Split right", "Bookmark", "Copy whole note", "Version history"]) {
    expect(actions).toContain(name);
  }
  await item(page, "Edit note").click();
  await expect(page.locator(".rich-editor")).toBeVisible();
});

test("both editors: format, undo, insert, link under the pointer", async ({ page }) => {
  await save(page, "Menu lab/Draft.md", "plain words here\n\n[[Welcome]]\n");
  await openNotes(page);
  await row(page, "Menu lab").click();
  await row(page, "Draft").click();
  await expect(page.locator(".note-pane .md")).toContainText("plain words here");

  await page.getByTitle("Source code view").click();
  const source = page.locator(".cm-content");
  const line = source.locator(".cm-line").first();
  await line.dblclick({ position: { x: 14, y: 10 } });
  await line.click({ button: "right", position: { x: 14, y: 10 } });
  await item(page, "Format").click();
  await item(page, "Bold").click();
  await expect(line).toHaveText("**plain** words here");
  await pick(page, source.locator(".cm-line").last(), "Undo");
  await expect(line).toHaveText("plain words here");
  // Several lines, pasted from the empty space under the text.
  await page.evaluate(() => navigator.clipboard.writeText("one\ntwo"));
  await pick(page, source.locator(".cm-line").last(), "Paste");
  await page.keyboard.type("!");
  await expect(source.locator(".cm-line")).toHaveText(["plain words here", "", "[[Welcome]]", "one", "two!"]);
  await source.locator(".cm-line", { hasText: "Welcome" }).click({ button: "right", position: { x: 30, y: 10 } });
  await expect(item(page, "Open “Welcome”")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByTitle("Edit view").click();
  const rich = page.locator(".rich-editor");
  const first = rich.locator("p").first();
  await first.dblclick({ position: { x: 12, y: 8 } });
  await first.click({ button: "right", position: { x: 12, y: 8 } });
  await item(page, "Format").hover();
  await item(page, "Bold").click();
  await expect(rich.locator("b, strong")).toHaveText("plain");
  await expect.poll(() => read(page, "Menu lab/Draft.md")).toContain("**plain** words here");

  // After a menu was dismissed, the toolbar works where the caret is now.
  await first.click({ button: "right", position: { x: 12, y: 8 } });
  await page.keyboard.press("Escape");
  await first.dblclick({ position: { x: 60, y: 8 } });
  await page.locator(".rich-editor-toolbar").getByTitle("Italic").click();
  await expect(rich.locator("i, em")).toHaveText("words");

  page.on("dialog", (dialog) => void dialog.accept());
  await page.getByTitle("Reading view", { exact: true }).click();
  await pick(page, row(page, "Menu lab"), "Delete folder");
  await expect(row(page, "Menu lab")).toHaveCount(0);
});

test("study pages: dates, topics, sources", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Today", exact: true }).click();
  await page.getByRole("button", { name: "Add date" }).click();
  const form = page.locator(".deadline-form");
  await form.getByLabel("What is due").fill("Menu exam");
  await form.getByLabel("Date").fill("2099-05-01");
  await form.locator("button[type=submit]").click();
  const deadline = page.locator(".deadline", { hasText: "Menu exam" });
  await pick(page, deadline, "Copy");
  await expect.poll(() => clipboard(page)).toContain("Menu exam (");
  page.once("dialog", (dialog) => void dialog.accept());
  await pick(page, deadline, "Remove");
  await expect(deadline).toHaveCount(0);

  await page.getByRole("button", { name: "Source search", exact: true }).click();
  await page.getByPlaceholder("Search your materials…").fill("reliability");
  await page.keyboard.press("Enter");
  const hit = page.locator(".search-result-open").first();
  await pick(page, hit.locator("h4"), "Ask in chat about this passage");
  const dock = page.locator(".chat-dock");
  await expect(dock.locator(".composer textarea")).toHaveValue(/^> /);
  await pick(page, hit.locator("h4"), "Open in Notes");
  await expect(page.locator(".note-pane .md")).toBeVisible();

  // "Search sources" fills in the search page and runs it.
  const text = page.locator(".note-pane .md p").first();
  await text.dblclick({ position: { x: 12, y: 8 } });
  await text.click({ button: "right", position: { x: 12, y: 8 } });
  await item(page, /^Search sources for/).click();
  await expect(page.locator(".search-result-open").first()).toBeVisible();
  await expect(page.getByPlaceholder("Search your materials…")).not.toHaveValue("");
});

test("typing survives a rename, a slow save and a name that is taken", async ({ page }) => {
  await save(page, "Menu safe/Old/Target.md", "# Target\n");
  await save(page, "Menu safe/Writer.md", "Links to [[Menu safe/Old/Target]].\n");
  await openNotes(page);
  await row(page, "Menu safe").click();
  await row(page, "Writer").click();
  await page.getByTitle("Source code view").click();
  const source = page.locator(".cm-content");

  // A folder is renamed while the open note has unsaved text and a link into it.
  await page.route("**/vault/rename", async (route) => {
    await page.waitForTimeout(700);
    await route.continue();
  });
  await source.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("typed before");
  page.once("dialog", (dialog) => void dialog.accept("New"));
  await pick(page, row(page, "Old"), "Rename…");
  await expect(page.locator(".workspace[inert]")).toBeVisible();
  await page.keyboard.type(" typed meanwhile"); // goes nowhere, so it can't be saved to the wrong place
  await expect(row(page, "New")).toBeVisible();
  await expect(page.locator(".workspace[inert]")).toHaveCount(0);
  await expect(source).toContainText("[[Menu safe/New/Target]]");
  await page.waitForTimeout(1500); // longer than the autosave delay
  expect(await read(page, "Menu safe/Writer.md")).toBe("Links to [[Menu safe/New/Target]].\ntyped before");
  expect(await read(page, "Menu safe/Old/Target.md")).toBeNull();

  // "../Writer" is an existing note, also when it's spelled from another folder.
  page.once("dialog", (dialog) => void dialog.accept("../Writer"));
  await pick(page, row(page, "New"), "New note here…");
  await expect(page.getByText("Already exists: Menu safe/Writer.md")).toBeVisible();
  expect(await read(page, "Menu safe/Writer.md")).toContain("typed before");
  expect(errors.get(page)!.splice(0).join()).toContain("409");

  // A save that answers after another note was opened leaves that note alone.
  let slow = true;
  await page.route("**/vault/note", async (route) => {
    if (slow && route.request().method() === "PUT") {
      slow = false;
      await page.waitForTimeout(1200);
    }
    await route.continue();
  });
  await source.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" and after");
  await page.keyboard.press("Control+s");
  await row(page, "New").click();
  await row(page, "Target").click();
  await expect(heading(page)).toHaveText("Target");
  await page.waitForTimeout(1800);
  await expect(heading(page)).toHaveText("Target");
  await row(page, "Writer").click();
  await expect(page.locator(".note-pane .md")).toContainText("typed before and after");
  expect(await read(page, "Menu safe/New/Target.md")).toBe("# Target\n");

  page.once("dialog", (dialog) => void dialog.accept());
  await pick(page, row(page, "Menu safe"), "Delete folder");
  await expect(row(page, "Menu safe")).toHaveCount(0);
});

test("wiki, graphs and lecture pages", async ({ page }) => {
  const wiki = "StudyCopilot/Wiki/Menu wiki/Concepts";
  const source = (title: string, body: string) => `---\ntitle: ${title}\ntype: concept\n---\n\n${body}\n`;
  await save(page, `${wiki}/Menu alpha.md`, source("Menu alpha", "Alpha builds on [[Menu beta]]."));
  await save(page, `${wiki}/Menu beta.md`, source("Menu beta", "Beta comes first."));

  await page.goto("/");
  await page.getByRole("button", { name: "Wiki", exact: true }).click();
  const listed = page.locator(".wiki-item", { hasText: "Menu alpha" });
  await listed.click();
  await pick(page, page.locator(".wiki-item", { hasText: "Menu beta" }), "Copy link");
  await expect.poll(() => clipboard(page)).toBe("[[Menu beta]]");
  // A link in the page is about the page it goes to.
  await pick(page, page.locator(".wiki-content [data-note-link]").first(), "Open");
  await expect(page.locator(".wiki-item.active")).toHaveText("Menu beta");

  await page.getByRole("button", { name: "Graph view" }).click();
  const canvas = page.locator(".wiki-force-canvas");
  await canvas.click({ button: "right", position: { x: 6, y: 6 } });
  await item(page, "Zoom to fit").click();
  await expect(menu(page)).toHaveCount(0);

  // The graph around one note: its nodes have the note menu.
  await openNotes(page);
  await page.locator(".tree-toolbar").click({ button: "right" });
  await item(page, "Expand all").click();
  await pick(page, row(page, "Menu alpha"), "Open");
  await pick(page, page.locator(".note-pane .page-title"), "Local graph");
  await expect(page.locator(".local-graph-canvas canvas").first()).toBeVisible();
  await page.locator(".local-graph-panel").getByTitle("Close").click();

  // A lecture file: its pages open in a viewer with a menu of its own.
  const folder = mkdtempSync(join(tmpdir(), "study-copilot-lecture-"));
  try {
    const pageObject = (number: number) =>
      `${number} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 300]/Contents ${number + 2} 0 R/Resources<</Font<</F 7 0 R>>>>>>endobj\n`;
    const text = (number: number, words: string) => {
      const stream = `BT /F 20 Tf 40 200 Td (${words}) Tj ET`;
      return `${number} 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj\n`;
    };
    writeFileSync(
      join(folder, "Menu slides.pdf"),
      "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>endobj\n" +
        pageObject(3) + pageObject(4) + text(5, "First slide about menus") + text(6, "Second slide about menus") +
        "7 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R/Size 8>>\n%%EOF\n",
    );
    expect((await page.request.post("/lecture-materials/import-folder", { data: { folder_path: folder } })).ok()).toBe(true);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  await page.getByRole("button", { name: "Lecture materials", exact: true }).click();
  await page.getByRole("button", { name: "Scan folder" }).click();
  await page.locator(".lecture-item").first().click();
  await pick(page, page.locator(".lecture-file-item", { hasText: "Menu slides" }).first(), "View pages");
  const viewer = page.locator(".lecture-viewer");
  await expect(viewer.locator(".lecture-viewer-page-count")).toHaveText("1 / 2");
  await pick(page, viewer.locator("img"), "Next page");
  await expect(viewer.locator(".lecture-viewer-page-count")).toHaveText("2 / 2");
  // Escape closes the menu first, then the viewer.
  await viewer.locator("img").click({ button: "right" });
  await expect(item(page, "Next page")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
});
