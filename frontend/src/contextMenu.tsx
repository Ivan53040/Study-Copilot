// The app's one right-click menu. Anything can open it with
// openContextMenu(event, items); ContextMenuHost (mounted once, next to the
// page) draws it on top of everything, keeps it inside the window and handles
// the keyboard: arrows, Home/End, first letter, Enter, Escape, → and ← for
// submenus.

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons";
import "./styles/context-menu.css";

export interface MenuAction {
  label: string;
  icon?: string;
  /** Keyboard shortcut or other short note, shown on the right. */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Shows a tick (for on/off and pick-one items). */
  checked?: boolean;
  run?: () => void;
  /** Opens a submenu instead of running something. */
  items?: MenuItems;
}

/** "-" is a separator. Falsy entries are skipped, so items can be conditional. */
export type MenuItems = (MenuAction | "-" | "" | false | null | undefined)[];
type Entry = MenuAction | "-";

type Place =
  | { kind: "point"; x: number; y: number }
  | { kind: "below"; rect: DOMRect; align: "left" | "right" }
  | { kind: "beside"; rect: DOMRect };

interface OpenMenu {
  key: number;
  place: Place;
  entries: Entry[];
  /** What was clicked: marked with data-menu-open while the menu is up. */
  owner: Element | null;
  returnFocus: HTMLElement | null;
}

const EDGE = 8;

let current: OpenMenu | null = null;
let nextKey = 0;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

function setCurrent(menu: OpenMenu | null) {
  current?.owner?.removeAttribute("data-menu-open");
  current = menu;
  current?.owner?.setAttribute("data-menu-open", "");
  listeners.forEach((listener) => listener());
}

/** Drops skipped entries and separators that would lead, trail or repeat. */
function tidy(items: MenuItems): Entry[] {
  const out: Entry[] = [];
  for (const item of items) {
    if (!item) continue;
    if (item === "-" && (!out.length || out[out.length - 1] === "-")) continue;
    if (item !== "-" && item.items && !tidy(item.items).length) continue;
    out.push(item);
  }
  while (out[out.length - 1] === "-") out.pop();
  return out;
}

function show(place: Place, items: MenuItems, owner: Element | null) {
  const entries = tidy(items);
  if (!entries.length) {
    closeContextMenu();
    return;
  }
  const active = document.activeElement;
  // Opened again from inside an open menu: go back to where the first one was.
  const returnFocus = active?.closest(".ctx-menu")
    ? current?.returnFocus ?? null
    : active instanceof HTMLElement && active !== document.body
      ? active
      : null;
  setCurrent({ key: ++nextKey, place, entries, owner, returnFocus });
}

const TEXT_FIELD =
  'textarea, select, input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"])';

/**
 * Places where the browser's own menu is the better one: text fields (spelling
 * suggestions, paste without a permission question), pictures in a note or
 * answer (copy / save image), players, and Shift + right-click anywhere.
 */
function wantsNativeMenu(event: React.MouseEvent): boolean {
  if (event.shiftKey && event.button === 2) return true;
  const target = event.target as Element;
  return Boolean(target.closest(`${TEXT_FIELD}, .md img, audio, video`));
}

/** Show `items` at the pointer (or, from the keyboard, at the focused element). */
export function openContextMenu(event: React.MouseEvent, items: MenuItems | (() => MenuItems)) {
  if (wantsNativeMenu(event)) return;
  event.preventDefault();
  event.stopPropagation();
  let { clientX: x, clientY: y } = event;
  if (event.button !== 2 && !x && !y) {
    const rect = (event.target as Element).getBoundingClientRect();
    x = rect.left + Math.min(24, rect.width / 2);
    y = rect.top + Math.min(24, rect.height / 2);
  }
  show({ kind: "point", x, y }, typeof items === "function" ? items() : items, event.currentTarget);
}

/** Show `items` under a button (for ⋮ buttons that share a right-click menu). */
export function openMenuBelow(button: Element, items: MenuItems, align: "left" | "right" = "right") {
  show({ kind: "below", rect: button.getBoundingClientRect(), align }, items, button);
}

export function closeContextMenu() {
  if (!current) return;
  const { returnFocus } = current;
  const active = document.activeElement;
  if (returnFocus?.isConnected && (!active || active === document.body || active.closest(".ctx-menu"))) {
    returnFocus.focus({ preventScroll: true });
  }
  setCurrent(null);
}

function position(menu: HTMLElement, place: Place) {
  // offset sizes, not getBoundingClientRect: the opening animation scales it.
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const maxLeft = window.innerWidth - width - EDGE;
  const maxTop = window.innerHeight - height - EDGE;
  let left: number;
  let top: number;
  if (place.kind === "point") {
    left = place.x > maxLeft && place.x - width >= EDGE ? place.x - width : place.x;
    top = place.y > maxTop && place.y - height >= EDGE ? place.y - height : place.y;
  } else if (place.kind === "below") {
    left = place.align === "left" ? place.rect.left : place.rect.right - width;
    top = place.rect.bottom + 4;
    if (top > maxTop && place.rect.top - height - 4 >= EDGE) top = place.rect.top - height - 4;
  } else {
    left = place.rect.right - 3;
    if (left > maxLeft && place.rect.left - width + 3 >= EDGE) left = place.rect.left - width + 3;
    top = place.rect.top - 6;
  }
  menu.style.left = `${Math.max(EDGE, Math.min(left, maxLeft))}px`;
  menu.style.top = `${Math.max(EDGE, Math.min(top, maxTop))}px`;
}

function MenuList({
  entries,
  place,
  focusFirst = false,
  label,
  onLeave,
}: {
  entries: Entry[];
  place: Place;
  /** Opened with the keyboard: start on the first item. */
  focusFirst?: boolean;
  label?: string;
  /** ← in a submenu. */
  onLeave?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [sub, setSub] = useState<{ index: number; rect: DOMRect; focusFirst: boolean } | null>(null);
  const hoverTimer = useRef<number>();

  const buttons = () => [
    ...(ref.current?.querySelectorAll<HTMLButtonElement>(":scope > button:not(:disabled)") ?? []),
  ];

  useLayoutEffect(() => {
    if (!ref.current) return;
    position(ref.current, place);
    if (focusFirst) buttons()[0]?.focus({ preventScroll: true });
    else if (!onLeave) ref.current.focus({ preventScroll: true });
    // A menu is placed once; opening another one mounts a new list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  const openSub = (index: number, button: HTMLElement, fromKeyboard: boolean) => {
    window.clearTimeout(hoverTimer.current);
    setSub((open) =>
      open?.index === index && !fromKeyboard
        ? open
        : { index, rect: button.getBoundingClientRect(), focusFirst: fromKeyboard },
    );
  };

  const activate = (entry: MenuAction, index: number, button: HTMLElement, fromKeyboard: boolean) => {
    if (entry.items) {
      openSub(index, button, fromKeyboard);
      return;
    }
    closeContextMenu();
    entry.run?.();
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const all = buttons();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const focus = (index: number) => {
      setSub(null);
      all[(index + all.length) % all.length]?.focus();
    };
    const hasSub = all[at]?.getAttribute("aria-haspopup") === "menu";
    if (event.key === "ArrowDown") focus(at + 1);
    else if (event.key === "ArrowUp") focus(at < 0 ? all.length - 1 : at - 1);
    else if (event.key === "Home") focus(0);
    else if (event.key === "End") focus(all.length - 1);
    else if (event.key === "Tab") closeContextMenu();
    else if (event.key === "Enter" || event.key === " " || (event.key === "ArrowRight" && hasSub)) {
      const index = Number(all[at]?.dataset.index ?? -1);
      const entry = entries[index];
      if (entry && entry !== "-") activate(entry, index, all[at], true);
    } else if (event.key === "ArrowLeft") onLeave?.();
    else if (event.key.length === 1) {
      const letter = event.key.toLowerCase();
      const order = [...all.slice(at + 1), ...all.slice(0, at + 1)];
      const match = order.find((button) => button.innerText.trim().toLowerCase().startsWith(letter));
      if (match) focus(all.indexOf(match));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const open = sub ? entries[sub.index] : null;
  return (
    <>
      <div
        ref={ref}
        className="ctx-menu"
        role="menu"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {entries.map((entry, index) =>
          entry === "-" ? (
            <div key={index} className="ctx-sep" role="separator" />
          ) : (
            <button
              key={index}
              type="button"
              role={entry.checked === undefined ? "menuitem" : "menuitemcheckbox"}
              aria-checked={entry.checked}
              aria-haspopup={entry.items ? "menu" : undefined}
              aria-expanded={entry.items ? sub?.index === index : undefined}
              data-index={index}
              tabIndex={-1}
              className={`ctx-item${entry.danger ? " danger" : ""}${sub?.index === index ? " open" : ""}`}
              disabled={entry.disabled}
              onClick={(event) => activate(entry, index, event.currentTarget, event.detail === 0)}
              // Moving, not entering: a menu that opens under a resting pointer
              // must not pick (or unfold) whatever happens to be there.
              onPointerMove={(event) => {
                const button = event.currentTarget;
                if (document.activeElement !== button) button.focus({ preventScroll: true });
                if (sub?.index === index) {
                  window.clearTimeout(hoverTimer.current);
                  return;
                }
                if (!entry.items && !sub) return;
                window.clearTimeout(hoverTimer.current);
                // A short wait, so crossing other items on the way into an
                // open submenu doesn't close it.
                hoverTimer.current = window.setTimeout(() => {
                  if (entry.items) openSub(index, button, false);
                  else setSub(null);
                }, 160);
              }}
              onPointerLeave={() => {
                if (!sub) window.clearTimeout(hoverTimer.current);
              }}
            >
              <span className="ctx-icon">{entry.icon && <Icon name={entry.icon} size={15} />}</span>
              <span className="ctx-label">{entry.label}</span>
              {entry.checked && <Icon name="check" size={14} />}
              {entry.hint && <span className="ctx-hint">{entry.hint}</span>}
              {entry.items && <Icon name="chevron-right" size={14} />}
            </button>
          ),
        )}
      </div>
      {sub && open && open !== "-" && open.items && (
        <div onPointerEnter={() => window.clearTimeout(hoverTimer.current)}>
          <MenuList
            key={`${sub.index}-${sub.focusFirst}`}
            entries={tidy(open.items)}
            place={{ kind: "beside", rect: sub.rect }}
            focusFirst={sub.focusFirst}
            label={open.label}
            onLeave={() => {
              const parent = ref.current?.querySelector<HTMLElement>(`:scope > [data-index="${sub.index}"]`);
              setSub(null);
              parent?.focus({ preventScroll: true });
            }}
          />
        </div>
      )}
    </>
  );
}

export function ContextMenuHost() {
  const menu = useSyncExternalStore(subscribe, () => current);

  useEffect(() => {
    if (!menu) return;
    const outside = (event: Event) => !(event.target as Element | null)?.closest?.(".ctx-menu");
    const onMouseDown = (event: MouseEvent) => {
      if (!outside(event)) return;
      closeContextMenu();
      // Like the system's menus: a left click elsewhere only closes the menu.
      // (A right click goes on to open the next one.)
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const swallow = (click: MouseEvent) => {
        click.preventDefault();
        click.stopPropagation();
      };
      document.addEventListener("click", swallow, { capture: true, once: true });
      document.addEventListener(
        "mouseup",
        () => window.setTimeout(() => document.removeEventListener("click", swallow, true)),
        { capture: true, once: true },
      );
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Only the menu closes, not also the dialog or page viewer under it.
      event.preventDefault();
      event.stopPropagation();
      closeContextMenu();
    };
    const onWheel = (event: Event) => outside(event) && closeContextMenu();
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("resize", closeContextMenu);
    window.addEventListener("blur", closeContextMenu);
    return () => {
      document.removeEventListener("mousedown", onMouseDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("wheel", onWheel, true);
      window.removeEventListener("resize", closeContextMenu);
      window.removeEventListener("blur", closeContextMenu);
    };
  }, [menu]);

  if (!menu) return null;
  return createPortal(<MenuList key={menu.key} entries={menu.entries} place={menu.place} />, document.body);
}
