// "Move to…": pick a vault folder by typing part of its path.

import { useMemo, useState } from "react";
import { Icon } from "../../icons";
import { basename, folderOf } from "./paths";
import type { ItemType } from "./noteMenus";

const SHOWN = 60;

export function FolderPicker({
  moving,
  folders,
  onPick,
  onClose,
}: {
  moving: { path: string; type: ItemType };
  folders: string[];
  /** "" is the vault root. */
  onPick: (folder: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [focus, setFocus] = useState(0);
  const { path, type } = moving;

  const matches = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const parent = folderOf(path).replace(/\/$/, "");
    return ["", ...folders].filter((folder) => {
      if (folder === parent || folder.startsWith("StudyCopilot/_backups")) return false;
      // A folder can't go into itself.
      if (type === "folder" && (folder === path || folder.startsWith(`${path}/`))) return false;
      const name = (folder || "vault root").toLowerCase();
      return words.every((word) => name.includes(word));
    });
  }, [folders, path, query, type]);

  const pick = (folder: string | undefined) => {
    if (folder === undefined) return;
    onClose();
    onPick(folder);
  };

  return (
    <div className="qo-backdrop" onMouseDown={(event) => event.button === 0 && onClose()}>
      <div
        className="qo-panel"
        role="dialog"
        aria-label={`Move ${basename(path)}`}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="qo-input-row">
          <Icon name="folder" size={17} />
          <input
            autoFocus
            value={query}
            placeholder={`Move “${basename(path)}” to…`}
            onChange={(event) => {
              setQuery(event.target.value);
              setFocus(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              const last = Math.min(matches.length, SHOWN) - 1;
              if (event.key === "Escape") onClose();
              else if (event.key === "ArrowDown") setFocus((index) => Math.min(index + 1, last));
              else if (event.key === "ArrowUp") setFocus((index) => Math.max(index - 1, 0));
              else if (event.key === "Enter") pick(matches[focus]);
              else return;
              event.preventDefault();
            }}
          />
        </div>
        <div className="qo-results">
          {matches.slice(0, SHOWN).map((folder, index) => (
            <button
              type="button"
              key={folder}
              ref={index === focus ? (row) => row?.scrollIntoView({ block: "nearest" }) : undefined}
              className={`popover-item${index === focus ? " focus" : ""}`}
              onMouseMove={() => index !== focus && setFocus(index)}
              onClick={() => pick(folder)}
            >
              <Icon name={folder ? "folder" : "library"} size={16} />
              <span className="grow">
                {folder ? basename(folder) : "Vault root"}
                {folder.includes("/") && (
                  <>
                    <br />
                    <small>{folderOf(folder).replace(/\/$/, "")}</small>
                  </>
                )}
              </span>
            </button>
          ))}
          {!matches.length && <div className="popover-empty">No matching folder.</div>}
        </div>
        <div className="qo-hint">
          {matches.length > SHOWN
            ? `${matches.length - SHOWN} more: type to narrow it down`
            : "↑↓ to move · Enter to choose · Esc to close"}
        </div>
      </div>
    </div>
  );
}
