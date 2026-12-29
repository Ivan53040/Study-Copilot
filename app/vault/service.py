"""Filesystem-backed note workspace: tree, read, edit, link graph.

This is independent of the RAG index — it reads notes straight from disk so the
app can act as a standalone Obsidian-style workspace. All access goes through the
workspace path-security helpers, so denied paths stay off-limits and edits are
confined to text notes inside the vault.
"""

from __future__ import annotations

import functools
import hashlib
import os
import re
import shutil
import stat as stat_module
import subprocess
import sys
import threading
import json
import posixpath
from datetime import datetime, timezone
from pathlib import Path

import frontmatter

from app.config.settings import Settings, get_settings
from app.logging_config import get_logger
from app.sync.gate import vault_write_gate
from app.vault import index as vault_index
from app.security.paths import (
    PathSecurityError,
    assert_readable,
    assert_workspace_readable,
    assert_workspace_writable,
    is_denied,
    is_denied_resolved,
    is_in_vault,
)

logger = get_logger("vault")

NOTE_EXTS = {".md", ".markdown", ".txt"}
_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*?)\s*#*\s*$")
_FENCE_RE = re.compile(r"^\s*(```|~~~)")
# [[Target]], [[Target#heading]], [[Target|alias]]
_WIKILINK_RE = re.compile(r"\[\[([^\]\|#]+)(?:[#\|][^\]]*)?\]\]")
_BACKUP_DIR = "StudyCopilot/_backups"

# Cached name-index + outgoing-links-per-note for the whole vault, so opening a
# note doesn't re-read every other note. Invalidated by a cheap stat signature.
_GRAPH_LOCK = threading.Lock()
_GRAPH_CACHE: dict = {"root": None, "sig": None, "index": {}, "outlinks": {}}

# Per-note cache shared with app.vault.links: rel -> (mtime_ns, size, text, links).
# ``text`` stays None until a mention scan asks for it; ``links`` are persisted to
# disk so a fresh process resolves backlinks without re-reading the whole vault
# (a cold read of every note costs ~20s on a large vault).
_NOTES_LOCK = threading.Lock()
_READ_LOCK = threading.Lock()  # one disk-reading build at a time
_NOTES_CACHE: dict = {"root": None, "entries": {}}
_DATA_DIR = Path(__file__).resolve().parents[2] / "data"


def _link_cache_path(root: str) -> Path:
    """Per-vault cache file, so distinct vaults can't clobber each other."""
    digest = hashlib.sha1(root.encode("utf-8")).hexdigest()[:12]
    return _DATA_DIR / f"vault_note_links_{digest}.json"


def _gated(fn=None, *, notify: bool = True):
    """Serialise vault mutations against in-flight sync runs (app.sync.gate).

    Afterwards the in-memory vault index (if running) is told the vault's
    structure changed, so the very next tree/note read already sees the
    result. ``notify=False`` is for functions that notify more precisely.
    """

    def decorate(func):
        @functools.wraps(func)
        def wrapper(*args, **kwargs):
            with vault_write_gate():
                result = func(*args, **kwargs)
            if notify:
                vault_index.notify_any_changed()
            return result

        return wrapper

    return decorate(fn) if fn is not None else decorate


def _vault_root(settings: Settings) -> Path:
    return Path(settings.vault.root).expanduser().resolve()


_REPARSE_POINT = getattr(stat_module, "FILE_ATTRIBUTE_REPARSE_POINT", 0)


def _is_plain(entry: os.DirEntry) -> bool:
    """A real file or folder: not a symlink, junction or other reparse point."""
    if entry.is_symlink():
        return False
    if _REPARSE_POINT:  # Windows: junctions are not reported as symlinks
        try:
            attributes = entry.stat(follow_symlinks=False).st_file_attributes
        except (OSError, AttributeError):
            return False
        return not attributes & _REPARSE_POINT
    return True


def walk_vault(settings: Settings, *, files: bool = True, skip_dirs: frozenset[str] = frozenset()):
    """Yield the vault's visible folders and note files, fast.

    Yields ``("dir", rel, abs_path, None)`` for every visible folder (the root
    is ``""``) and, when ``files`` is true, ``("file", rel, abs_path, entry)``
    for every note file, in the same top-down order as ``os.walk``.

    Visibility matches the previous ``os.walk`` + ``is_denied`` rules exactly:
    hidden and denied entries are skipped and symlinked folders are never
    entered. It is much faster on Windows because
      * entries under the resolved root are already canonical, so the deny
        rules run on the path string (``is_denied_resolved``) instead of
        ``Path.resolve()`` opening every file; symlinks, junctions and
        anything inside a junction still get the full resolve-based check;
      * ``entry.stat()`` for size/mtime comes from the directory listing
        itself on Windows, with no extra system call per file.
    ``skip_dirs`` prunes folders with those exact names (and their subtrees).
    """
    root = _vault_root(settings)
    stack: list[tuple[str, str, bool]] = [(str(root), "", True)]
    while stack:
        dirpath, rel_dir, canonical = stack.pop()
        yield "dir", rel_dir, dirpath, None
        try:
            with os.scandir(dirpath) as iterator:
                entries = list(iterator)
        except OSError:
            continue
        subdirs: list[tuple[str, str, bool]] = []
        for entry in entries:
            name = entry.name
            if name.startswith("."):
                continue
            try:
                is_dir = entry.is_dir()
            except OSError:
                is_dir = False
            if not is_dir and (not files or Path(name).suffix.lower() not in NOTE_EXTS):
                continue
            if is_dir and (name in skip_dirs or entry.is_symlink()):
                continue  # os.walk never descends into symlinked folders
            plain = canonical and _is_plain(entry)
            denied = (
                is_denied_resolved(Path(entry.path), settings)
                if plain
                else is_denied(entry.path, settings)
            )
            if denied:
                continue
            rel = f"{rel_dir}/{name}" if rel_dir else name
            if is_dir:
                subdirs.append((entry.path, rel, plain))
            else:
                yield "file", rel, entry.path, entry
        stack.extend(reversed(subdirs))


def _scan_files(settings: Settings) -> list[tuple[str, str, int, int]]:
    """``(rel, abs_path, mtime_ns, size)`` for every visible note.

    Served from the in-memory index when the app runs it (no disk walk at all);
    otherwise one fast walk.
    """
    index = vault_index.get(settings)
    if index is not None:
        return [
            (rel, path, mtime_ns, size)
            for rel, (path, mtime_ns, size) in index.snapshot().files.items()
        ]
    out: list[tuple[str, str, int, int]] = []
    for kind, rel, path, entry in walk_vault(settings):
        if kind != "file":
            continue
        try:
            stat = entry.stat()  # served from the directory listing on Windows
        except OSError:
            continue
        out.append((rel, path, stat.st_mtime_ns, stat.st_size))
    return out


def _iter_notes(settings: Settings):
    index = vault_index.get(settings)
    if index is not None:
        for rel, (path, _mtime, _size) in index.snapshot().files.items():
            yield Path(path), rel
        return
    for kind, rel, path, _entry in walk_vault(settings):
        if kind == "file":
            yield Path(path), rel


def visible_folders(
    settings: Settings, skip_dirs: frozenset[str] = frozenset()
) -> list[str]:
    """Vault-relative paths of every visible folder (the root excluded).

    ``skip_dirs`` leaves out folders with those names and everything below them.
    """
    index = vault_index.get(settings)
    if index is not None:
        return [
            rel
            for rel in index.snapshot().dirs
            if rel and not any(part in skip_dirs for part in rel.split("/"))
        ]
    return [
        rel
        for kind, rel, _path, _entry in walk_vault(settings, files=False, skip_dirs=skip_dirs)
        if kind == "dir" and rel
    ]


def _slugify(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def extract_headings(text: str) -> list[dict]:
    out: list[dict] = []
    in_fence = False
    for line in text.splitlines():
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        m = _HEADING_RE.match(line)
        if m:
            heading = m.group(2).strip()
            out.append(
                {"level": len(m.group(1)), "text": heading, "slug": _slugify(heading)}
            )
    return out


def extract_links(text: str) -> list[str]:
    seen: list[str] = []
    for m in _WIKILINK_RE.finditer(text):
        target = m.group(1).strip()
        if target and target not in seen:
            seen.append(target)
    return seen


def list_tree(settings: Settings | None = None) -> dict:
    """Nested folder/file tree of the vault (includes empty folders)."""
    settings = settings or get_settings()
    index = vault_index.get(settings)
    if index is not None:
        return index.tree()
    root: dict = {"name": "", "path": "", "type": "folder", "children": {}}

    def ensure_folder(rel: str) -> dict:
        node = root
        if not rel:
            return node
        acc: list[str] = []
        for part in rel.split("/"):
            acc.append(part)
            child = node["children"].get(part)
            if child is None:
                child = {
                    "name": part,
                    "path": "/".join(acc),
                    "type": "folder",
                    "children": {},
                }
                node["children"][part] = child
            node = child
        return node

    for kind, rel, _path, _entry in walk_vault(settings):
        if kind == "dir":
            ensure_folder(rel)
            continue
        parent, _, name = rel.rpartition("/")
        ensure_folder(parent)["children"][name] = {
            "name": name,
            "path": rel,
            "type": "file",
        }

    def to_list(node: dict) -> dict:
        children = node["children"].values()
        folders = sorted(
            (to_list(c) for c in children if c["type"] == "folder"),
            key=lambda c: c["name"].lower(),
        )
        files = sorted(
            (c for c in children if c["type"] == "file"),
            key=lambda c: c["name"].lower(),
        )
        return {
            "name": node["name"],
            "path": node["path"],
            "type": "folder",
            "children": folders + files,
        }

    return to_list(root)


def _load_link_cache(root: str) -> dict[str, tuple[int, int, list[str]]]:
    """Persisted ``rel -> (mtime_ns, size, links)`` for one vault root."""
    try:
        raw = json.loads(_link_cache_path(root).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    if raw.get("root") != root:
        return {}
    out: dict[str, tuple[int, int, list[str]]] = {}
    for rel, item in raw.get("entries", {}).items():
        if isinstance(item, list) and len(item) == 3:
            mtime, size, links = item
            out[rel] = (int(mtime), int(size), [str(x) for x in links])
    return out


def _save_link_cache(root: str, entries: dict) -> None:
    payload = {
        "root": root,
        "entries": {
            rel: [mtime, size, links]
            for rel, (mtime, size, _text, links) in entries.items()
            if links is not None
        },
    }
    path = _link_cache_path(root)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload), encoding="utf-8")
    except OSError:
        logger.warning("Could not persist note link cache at %s", path)


def _note_entries(
    settings: Settings, *, need_text: bool
) -> dict[str, tuple[int, int, str | None, list[str] | None]]:
    """Cached text/links per note; only re-reads files whose (mtime, size) moved.

    ``need_text`` also materialises each note's full text (used by the mention
    scans in app.vault.links). Links alone never force a read when the persisted
    link cache already covers the file.
    """
    root = str(_vault_root(settings))
    scanned: list[tuple[str, Path, int, int]] = [
        (rel, Path(path), mtime_ns, size)
        for rel, path, mtime_ns, size in _scan_files(settings)
    ]

    with _NOTES_LOCK:
        if _NOTES_CACHE["root"] != root:
            seeded = {
                rel: (mtime, size, None, links)
                for rel, (mtime, size, links) in _load_link_cache(root).items()
            }
            _NOTES_CACHE.update(root=root, entries=seeded)
        snapshot = dict(_NOTES_CACHE["entries"])

    def usable(
        item: tuple[int, int, str | None, list[str] | None] | None,
        mtime_ns: int,
        size: int,
    ) -> bool:
        return (
            item is not None
            and item[0] == mtime_ns
            and item[1] == size
            and item[3] is not None
            and (not need_text or item[2] is not None)
        )

    pending = [e for e in scanned if not usable(snapshot.get(e[0]), e[2], e[3])]
    if pending:
        with _READ_LOCK:  # concurrent callers share one pass over the disk
            with _NOTES_LOCK:
                snapshot = dict(_NOTES_CACHE["entries"])
            changed = False
            for rel, path, mtime_ns, size in pending:
                if usable(snapshot.get(rel), mtime_ns, size):
                    continue
                try:
                    text = path.read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                snapshot[rel] = (mtime_ns, size, text, extract_links(text))
                changed = True
            if changed:
                live = {rel: snapshot[rel] for rel, _p, _m, _s in scanned if rel in snapshot}
                with _NOTES_LOCK:
                    _NOTES_CACHE["entries"].update(
                        {rel: live[rel] for rel in live}
                    )
                _save_link_cache(root, live)

    return {
        rel: snapshot[rel] for rel, _p, _m, _s in scanned if rel in snapshot
    }


def note_texts(settings: Settings | None = None) -> dict[str, str]:
    """Full text of every note in the vault, cached by (mtime, size)."""
    settings = settings or get_settings()
    entries = _note_entries(settings, need_text=True)
    return {rel: item[2] for rel, item in entries.items() if item[2] is not None}


def warm_note_cache(settings: Settings | None = None) -> None:
    """Fill the note cache in the background so the first open is instant."""
    try:
        note_texts(settings)
    except Exception:  # noqa: BLE001 - warming must never kill the caller's thread
        logger.exception("Warming the note cache failed")


def _link_graph(settings: Settings) -> tuple[dict[str, str], dict[str, list[str]]]:
    """Return ``(name_index, outgoing_links_per_note)`` for the whole vault.

    Backed by the shared per-note cache (and its on-disk link snapshot), so
    repeat opens do a stat-only walk instead of reading every note's content.
    """
    root = str(_vault_root(settings))
    # With the in-memory index, one snapshot version pins every note's
    # (mtime, size), so the graph can be reused without touching the notes.
    live_index = vault_index.get(settings)
    version = (id(live_index), live_index.snapshot().generation) if live_index else None
    if version is not None:
        with _GRAPH_LOCK:
            if _GRAPH_CACHE["root"] == root and _GRAPH_CACHE.get("version") == version:
                return _GRAPH_CACHE["index"], _GRAPH_CACHE["outlinks"]

    entries = _note_entries(settings, need_text=False)
    signature = tuple(
        sorted((rel, item[0], item[1]) for rel, item in entries.items())
    )

    with _GRAPH_LOCK:
        if _GRAPH_CACHE["root"] == root and _GRAPH_CACHE["sig"] == signature:
            _GRAPH_CACHE["version"] = version
            return _GRAPH_CACHE["index"], _GRAPH_CACHE["outlinks"]

    index: dict[str, str] = {}
    outlinks: dict[str, list[str]] = {}
    for rel, item in entries.items():
        index.setdefault(Path(rel).stem.lower(), rel)
        outlinks[rel] = item[3] or []

    with _GRAPH_LOCK:
        _GRAPH_CACHE.update(
            root=root, sig=signature, version=version, index=index, outlinks=outlinks
        )
    return index, outlinks


def _read_note_file(relpath: str, settings: Settings) -> tuple[Path, str]:
    abs_path = assert_workspace_readable(_vault_root(settings) / relpath, settings)
    if not abs_path.exists():
        raise FileNotFoundError(f"Note not found: {relpath}")
    return abs_path, abs_path.read_text(encoding="utf-8", errors="replace")


def _resolve_links(relpath: str, raw: str, settings: Settings) -> tuple[list[dict], list[dict]]:
    """``(outgoing links resolved to paths, backlinks)`` for one note."""
    index, outlinks = _link_graph(settings)
    # Resolve this note's outgoing links from its freshly-read content.
    resolved = [
        {"name": n, "path": index.get(n.lower())} for n in extract_links(raw)
    ]
    # Backlinks: any other note whose body links to this note's name.
    this_stem = Path(relpath).stem.lower()
    backlinks: list[dict] = [
        {"path": rel, "title": Path(rel).stem}
        for rel, targets in outlinks.items()
        if rel != relpath and any(t.lower() == this_stem for t in targets)
    ]
    return resolved, backlinks


def read_note(
    relpath: str, settings: Settings | None = None, *, with_links: bool = True
) -> dict:
    """A note's text, frontmatter and headings, plus its links.

    ``with_links=False`` skips the vault-wide link lookup so the text can be
    shown at once; ``links``/``backlinks`` are then empty and ``note_links``
    fills them in.
    """
    settings = settings or get_settings()
    abs_path, raw = _read_note_file(relpath, settings)
    try:
        post = frontmatter.loads(raw)
        meta, body = dict(post.metadata), post.content
    except Exception:
        meta, body = {}, raw

    resolved, backlinks = _resolve_links(relpath, raw, settings) if with_links else ([], [])
    return {
        "path": relpath,
        "name": Path(relpath).stem,
        "content": raw,
        "frontmatter": meta,
        "headings": extract_headings(body),
        "links": resolved,
        "backlinks": backlinks,
        "links_loaded": with_links,
        "editable": abs_path.suffix.lower()
        in set(settings.workspace.editable_extensions),
    }


def note_links(relpath: str, settings: Settings | None = None) -> dict:
    """Only a note's resolved outgoing links and backlinks."""
    settings = settings or get_settings()
    _abs_path, raw = _read_note_file(relpath, settings)
    resolved, backlinks = _resolve_links(relpath, raw, settings)
    return {"path": relpath, "links": resolved, "backlinks": backlinks}


def _prune_backups(backup_dir: Path, note_name: str, settings: Settings) -> None:
    """Keep only the newest ``max_backups_per_note`` ``.bak`` files for a note."""
    keep = settings.workspace.max_backups_per_note
    if keep <= 0:  # 0 (or negative) means unlimited history
        return
    backups = sorted(
        backup_dir.glob(f"{note_name}.*.bak"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    for stale in backups[keep:]:
        try:
            stale.unlink()
        except OSError:
            logger.warning("Could not prune old backup %s", stale)


@_gated(notify=False)
def write_note(
    relpath: str,
    content: str,
    settings: Settings | None = None,
    *,
    create: bool = False,
) -> dict:
    """Save a note. ``create`` is for new notes: it never touches an existing file."""
    settings = settings or get_settings()
    root = _vault_root(settings)
    abs_path = assert_workspace_writable(root / relpath, settings)
    existed = abs_path.exists()
    if create:
        relpath = abs_path.relative_to(root).as_posix()  # "Week 1/../New.md" is "New.md"
        if existed:
            raise FileExistsError(f"Already exists: {relpath}")

    backup_path = None
    if settings.workspace.backup_on_edit and abs_path.exists():
        stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
        backup = root / _BACKUP_DIR / f"{relpath}.{stamp}.bak"
        backup.parent.mkdir(parents=True, exist_ok=True)
        backup.write_text(
            abs_path.read_text(encoding="utf-8", errors="replace"), encoding="utf-8"
        )
        backup_path = str(backup)
        _prune_backups(backup.parent, Path(relpath).name, settings)

    abs_path.parent.mkdir(parents=True, exist_ok=True)
    abs_path.write_text(content, encoding="utf-8")
    # An edit only changes this note's content; a new note changes the tree.
    vault_index.notify_changed(
        settings, Path(relpath).as_posix(), content_only=existed
    )
    logger.info("Edited note %s (backup=%s)", relpath, bool(backup_path))
    return {"path": relpath, "written": True, "backup": backup_path}


@_gated
def create_folder(relpath: str, settings: Settings | None = None) -> dict:
    settings = settings or get_settings()
    if not settings.workspace.allow_edit:
        raise PathSecurityError("Editing is disabled.")
    p = (_vault_root(settings) / relpath).expanduser().resolve()
    if not is_in_vault(p, settings):
        raise PathSecurityError(f"Folder not allowed: {relpath}")
    p.mkdir(parents=True, exist_ok=True)
    return {"path": relpath, "created": True}


def _rewrite_links_to(from_rel: str, to_rel: str, settings: Settings) -> set[str]:
    """Retarget every ``[[wikilink]]`` after a rename; returns the notes changed.

    Preserves ``#heading`` and ``|alias`` parts, and the ``!`` of embeds,
    because only the ``[[Name`` prefix is rewritten. Notes that are not
    editable (per workspace rules) are left untouched.
    """
    old_stem, new_stem = Path(from_rel).stem, Path(to_rel).stem
    if old_stem == new_stem:
        return set()
    pattern = re.compile(
        rf"\[\[\s*{re.escape(old_stem)}\s*(?=[\]#|])", re.IGNORECASE
    )
    changed: set[str] = set()
    for path, rel in _iter_notes(settings):
        if rel == to_rel:
            continue
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        new_text, hits = pattern.subn(lambda _m: f"[[{new_stem}", text)
        if not hits:
            continue
        try:
            write_note(rel, new_text, settings)
            changed.add(rel)
        except PathSecurityError:
            continue
    return changed


def _split_ext(path: str) -> tuple[str, str]:
    """A link target without its note extension, and that extension (or "")."""
    name, ext = posixpath.splitext(path)
    return (name, ext) if ext.lower() in NOTE_EXTS else (path, "")


def _plan_path_links(
    from_rel: str, to_rel: str, is_folder: bool, settings: Settings
) -> dict[str, dict[str, str]]:
    """New spellings for links with a path in them, when ``from_rel`` moves.

    ``{note (at its new place): {link target: new target}}``. The app looks
    ``[[Sub/Note]]`` up from the vault root first, then next to the note it is
    written in, so either end of a link can move. Call this before the move.
    (A bare ``[[Note]]`` is found by its name, wherever the note is.)
    """
    root = _vault_root(settings)
    outlinks = _link_graph(settings)[1]
    notes = {rel.lower() for rel in outlinks}
    source, source_ext = _split_ext(from_rel)
    target_name, target_ext = _split_ext(to_rel)

    def moved(path: str) -> str:
        """Where ``path`` (as spelled in a link) is after the move."""
        if is_folder:
            inside = path.lower().startswith(f"{from_rel.lower()}/")
            return f"{to_rel}{path[len(from_rel):]}" if inside else path
        name, ext = _split_ext(path)
        if name.lower() != source.lower() or (ext and ext.lower() != source_ext.lower()):
            return path
        # Without an extension a link means the .md file.
        if not ext and source_ext.lower() != ".md" and f"{name}.md".lower() in notes:
            return path
        return f"{target_name}{target_ext if ext or target_ext.lower() != '.md' else ''}"

    def exists(path: str) -> bool:
        if (path if _split_ext(path)[1] else f"{path}.md").lower() in notes:
            return True
        try:  # a lecture file or picture
            return bool(posixpath.splitext(path)[1]) and (root / path).is_file()
        except (OSError, ValueError):
            return False

    def respell(link: str, folder: str, new_folder: str) -> str:
        """``link`` is written in a note in ``folder``, later in ``new_folder``."""
        plain = link.removeprefix("./")
        from_root = posixpath.normpath(plain)
        beside = posixpath.normpath(posixpath.join(folder, plain))
        in_vault = [path for path in (from_root, beside) if not path.startswith("..")]
        if folder == new_folder and all(moved(path) == path for path in in_vault):
            return link  # nothing it could open is moving
        # The file it opens; else the one it would, if that is what moves.
        opened = next((path for path in in_vault if exists(path)), None) or next(
            (path for path in in_vault if moved(path) != path), None
        )
        if opened is None:
            return link
        place = moved(opened)
        if opened == from_root:
            return link if place == opened else place
        near = posixpath.relpath(place, new_folder or ".")
        if near == plain:
            return link
        if near.startswith("../"):
            return near if plain.startswith("../") else place
        # Next to the note it could be mistaken for another file with that
        # name, or with that path from the vault root.
        if "/" not in near or exists(near) or near.lower().startswith(f"{new_folder.lower()}/"):
            return place
        return f"./{near}" if link.startswith("./") else near

    plan: dict[str, dict[str, str]] = {}
    for rel, links in outlinks.items():
        new_rel = to_rel if rel == from_rel else moved(rel)
        folders = posixpath.dirname(rel), posixpath.dirname(new_rel)
        for link in links:
            link = link.removesuffix("\\")  # [[Note\|alias]] inside a table
            if "/" not in link or link.startswith("/"):
                continue
            new_link = respell(link, *folders)
            if new_link != link:
                plan.setdefault(new_rel, {})[link] = new_link
    return plan


def _apply_path_links(plan: dict[str, dict[str, str]], settings: Settings) -> set[str]:
    """Write the links from :func:`_plan_path_links`; returns the notes changed."""
    pattern = re.compile(r"(\[\[\s*)([^\]|#]+?)(?=\s*\\?[\]|#])")
    changed: set[str] = set()
    for rel, links in plan.items():
        try:
            _, text = _read_note_file(rel, settings)
            new_text = pattern.sub(lambda m: m[1] + links.get(m[2], m[2]), text)
            if new_text != text:
                write_note(rel, new_text, settings)
                changed.add(rel)
        except (OSError, PathSecurityError):
            continue
    return changed


def _rename_folder(src: Path, from_rel: str, to_rel: str, settings: Settings) -> dict:
    root = _vault_root(settings)
    if not settings.workspace.allow_edit:
        raise PathSecurityError("Editing is disabled.")
    dst = (root / to_rel).resolve()
    if not is_in_vault(dst, settings) or dst == root:
        raise PathSecurityError(f"Folder not allowed: {to_rel}")
    from_rel = src.relative_to(root).as_posix()
    new_rel = dst.relative_to(root).as_posix()
    # Any case: "studycopilot" is the same folder on Windows and macOS.
    parts = f"{from_rel}/{new_rel}".lower().split("/")
    if src == root or "studycopilot" in parts:
        raise PathSecurityError("System folders cannot be moved or renamed.")
    if dst.exists():
        raise FileExistsError(f"Target already exists: {to_rel}")
    if dst.is_relative_to(src):
        raise PathSecurityError("A folder cannot be moved inside itself.")
    plan = _plan_path_links(from_rel, new_rel, True, settings)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src), str(dst))
    links_updated = len(_apply_path_links(plan, settings))
    logger.info(
        "Moved folder %s -> %s (links updated in %d notes)", from_rel, new_rel, links_updated
    )
    return {"from": from_rel, "to": new_rel, "links_updated": links_updated}


@_gated
def rename_note(
    from_rel: str, to_rel: str, settings: Settings | None = None
) -> dict:
    """Rename/move a note (text files only) or a folder within the vault.

    When the note's name changes, wikilinks across the vault are retargeted
    to the new name (Obsidian's "update internal links" behavior); renaming a
    folder does the same for links that spell out the folder.
    """
    settings = settings or get_settings()
    root = _vault_root(settings)
    folder = assert_workspace_readable(root / from_rel, settings)
    if folder.is_dir():
        return _rename_folder(folder, from_rel, to_rel, settings)
    src = assert_workspace_writable(root / from_rel, settings)
    if not src.exists():
        raise FileNotFoundError(f"Note not found: {from_rel}")
    dst = assert_workspace_writable(root / to_rel, settings)
    if dst.exists():
        raise FileExistsError(f"Target already exists: {to_rel}")
    old_rel = src.relative_to(root).as_posix()
    new_rel = dst.relative_to(root).as_posix()
    plan = _plan_path_links(old_rel, new_rel, False, settings)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src), str(dst))
    links_updated = len(
        _rewrite_links_to(from_rel, new_rel, settings) | _apply_path_links(plan, settings)
    )
    logger.info(
        "Renamed note %s -> %s (links updated in %d notes)",
        from_rel,
        new_rel,
        links_updated,
    )
    return {"from": from_rel, "to": new_rel, "links_updated": links_updated}


@_gated
def move_item(
    from_rel: str, to_folder: str, settings: Settings | None = None
) -> dict:
    """Move a file or folder to another folder while preserving its name.

    Links with a path in them (``[[Folder/Note]]``) follow it.
    """
    settings = settings or get_settings()
    if not settings.workspace.allow_edit:
        raise PathSecurityError("Editing is disabled.")
    root = _vault_root(settings)
    src = assert_workspace_readable(root / from_rel, settings)
    folder = (root / to_folder).resolve()
    if not src.exists():
        raise FileNotFoundError(f"Path not found: {from_rel}")
    if not folder.is_dir() or not is_in_vault(folder, settings):
        raise PathSecurityError(f"Destination folder not allowed: {to_folder}")
    if src == root or "StudyCopilot" in src.relative_to(root).parts:
        raise PathSecurityError("System folders cannot be moved.")
    dst = folder / src.name
    if dst.exists():
        raise FileExistsError(f"Target already exists: {dst.relative_to(root)}")
    old_rel = src.relative_to(root).as_posix()
    new_rel = dst.relative_to(root).as_posix()
    if src.is_dir():
        return _rename_folder(src, old_rel, new_rel, settings) | {"type": "folder"}
    if src.suffix.lower() in NOTE_EXTS:
        assert_workspace_writable(src, settings)
    plan = _plan_path_links(old_rel, new_rel, False, settings)
    shutil.move(str(src), str(dst))
    links_updated = len(_apply_path_links(plan, settings))
    return {"from": from_rel, "to": new_rel, "type": "file", "links_updated": links_updated}


@_gated
def import_files(
    source_paths: list[str],
    target_folder: str = "",
    settings: Settings | None = None,
) -> dict:
    """Copy user-dropped files/directories into a vault folder."""
    settings = settings or get_settings()
    if not settings.workspace.allow_edit:
        raise PathSecurityError("Editing is disabled.")
    root = _vault_root(settings)
    destination = (root / target_folder).resolve()
    if not destination.is_dir() or not is_in_vault(destination, settings):
        raise PathSecurityError(f"Import destination not allowed: {target_folder}")

    imported: list[dict] = []
    for raw in source_paths[:50]:
        src = Path(raw).expanduser().resolve()
        if not src.exists():
            continue
        if src == root:
            raise PathSecurityError("The vault root cannot be imported into itself.")
        try:
            destination.relative_to(src)
            raise PathSecurityError("A folder cannot be imported inside itself.")
        except ValueError:
            pass
        base_name = src.name
        dst = destination / base_name
        stem, suffix = dst.stem, dst.suffix
        counter = 2
        while dst.exists():
            dst = destination / f"{stem} {counter}{suffix}"
            counter += 1
        if src.is_dir():
            shutil.copytree(src, dst)
        else:
            shutil.copy2(src, dst)
        imported.append(
            {
                "source": str(src),
                "path": dst.relative_to(root).as_posix(),
                "type": "folder" if dst.is_dir() else "file",
            }
        )
    return {"imported": imported, "count": len(imported)}


@_gated
def copy_note(
    from_rel: str, to_rel: str, settings: Settings | None = None
) -> dict:
    """Duplicate a text note within the vault."""
    settings = settings or get_settings()
    root = _vault_root(settings)
    src = assert_workspace_readable(root / from_rel, settings)
    if not src.exists():
        raise FileNotFoundError(f"Note not found: {from_rel}")
    dst = assert_workspace_writable(root / to_rel, settings)
    if dst.exists():
        raise FileExistsError(f"Target already exists: {to_rel}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dst)
    new_rel = dst.relative_to(root).as_posix()
    return {"from": from_rel, "to": new_rel}


@_gated
def merge_notes(
    target_rel: str,
    source_rel: str,
    delete_source: bool = False,
    settings: Settings | None = None,
) -> dict:
    """Append one text note to another, backing up the target first."""
    settings = settings or get_settings()
    root = _vault_root(settings)
    target = assert_workspace_writable(root / target_rel, settings)
    source = assert_workspace_readable(root / source_rel, settings)
    if not target.is_file() or not source.is_file():
        raise FileNotFoundError("Both merge paths must be files.")
    if target == source:
        raise ValueError("A note cannot be merged with itself.")
    target_text = target.read_text(encoding="utf-8", errors="replace")
    source_text = source.read_text(encoding="utf-8", errors="replace")
    separator = f"\n\n---\n\n## Merged from {source.stem}\n\n"
    result = write_note(target_rel, target_text.rstrip() + separator + source_text, settings)
    deleted = None
    if delete_source:
        deleted = delete_note(source_rel, settings)
    return {"target": target_rel, "source": source_rel, "deleted": deleted, **result}


@_gated
def set_note_property(
    relpath: str, key: str, value: str, settings: Settings | None = None
) -> dict:
    """Add or replace one YAML frontmatter property."""
    settings = settings or get_settings()
    if not key.strip() or "\n" in key:
        raise ValueError("Property name is invalid.")
    root = _vault_root(settings)
    path = assert_workspace_writable(root / relpath, settings)
    raw = path.read_text(encoding="utf-8", errors="replace")
    try:
        post = frontmatter.loads(raw)
        post.metadata[key.strip()] = value
        updated = frontmatter.dumps(post)
    except Exception:
        updated = f"---\n{key.strip()}: {json.dumps(value, ensure_ascii=False)}\n---\n\n{raw}"
    result = write_note(relpath, updated, settings)
    return {"path": relpath, "key": key.strip(), "value": value, **result}


def list_versions(relpath: str, settings: Settings | None = None) -> list[dict]:
    """List automatic backups for a note, newest first."""
    settings = settings or get_settings()
    root = _vault_root(settings)
    assert_workspace_readable(root / relpath, settings)
    backup_root = root / _BACKUP_DIR
    parent = backup_root / Path(relpath).parent
    pattern = f"{Path(relpath).name}.*.bak"
    versions: list[dict] = []
    if parent.exists():
        for path in sorted(parent.glob(pattern), key=lambda item: item.stat().st_mtime, reverse=True):
            versions.append(
                {
                    "id": path.relative_to(backup_root).as_posix(),
                    "timestamp": datetime.fromtimestamp(
                        path.stat().st_mtime, tz=timezone.utc
                    ).isoformat(),
                    "size": path.stat().st_size,
                    "content": path.read_text(encoding="utf-8", errors="replace"),
                }
            )
    return versions


@_gated
def restore_version(
    relpath: str, version_id: str, settings: Settings | None = None
) -> dict:
    """Restore one backup through write_note so the current version is preserved."""
    settings = settings or get_settings()
    root = _vault_root(settings)
    backup_root = (root / _BACKUP_DIR).resolve()
    version = (backup_root / version_id).resolve()
    try:
        version.relative_to(backup_root)
    except ValueError as exc:
        raise PathSecurityError("Version path is outside the backup area.") from exc
    if not version.is_file() or version.suffix.lower() != ".bak":
        raise FileNotFoundError("Version not found.")
    return write_note(
        relpath,
        version.read_text(encoding="utf-8", errors="replace"),
        settings,
    )


@_gated
def delete_note(relpath: str, settings: Settings | None = None) -> dict:
    """Delete a note or folder reversibly into the vault backup area."""
    settings = settings or get_settings()
    root = _vault_root(settings)
    src = assert_workspace_readable(root / relpath, settings)
    if not src.exists():
        raise FileNotFoundError(f"Path not found: {relpath}")
    if src == root or src == settings.output_root.resolve():
        raise PathSecurityError("The vault root and StudyCopilot system folder cannot be deleted.")
    if src.is_file():
        src = assert_workspace_writable(src, settings)
    elif not settings.workspace.allow_edit or not is_in_vault(src, settings):
        raise PathSecurityError(f"Folder not editable: {relpath}")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S-%f")
    dest = root / _BACKUP_DIR / "_deleted" / f"{relpath}.{stamp}"
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src), str(dest))
    logger.info("Deleted path %s (backup %s)", relpath, dest)
    return {"deleted": relpath, "backup": str(dest)}


def _open_in_os(path: Path, *, reveal: bool = False) -> None:
    """Open a file in its default app, or show it in Finder / Explorer / the file manager."""
    if sys.platform == "win32":
        if reveal:
            # One string, with only the path quoted: quoted as a list argument
            # ("/select,C:\\a b"), explorer opens Documents for paths with spaces.
            # It often returns a non-zero exit even on success; don't check it.
            subprocess.Popen(f'explorer /select,"{path}"')
        else:
            os.startfile(str(path))  # noqa: S606 - desktop app, user-initiated
    elif sys.platform == "darwin":
        subprocess.Popen(["open", "-R", str(path)] if reveal else ["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path.parent if reveal else path)])


def _existing_source(path: str, settings: Settings) -> Path:
    """A vault-relative path, or the absolute path of an indexed source
    (lecture and past-paper folders can be outside the vault)."""
    supplied = Path(path).expanduser()
    vault_path = _vault_root(settings) / supplied  # an absolute path replaces the root
    p = (
        assert_readable(supplied, settings)
        if supplied.is_absolute() and not is_in_vault(vault_path, settings)
        else assert_workspace_readable(vault_path, settings)
    )
    if not p.exists():
        raise FileNotFoundError(f"Source not found: {path}")
    return p


def reveal_note(relpath: str, settings: Settings | None = None) -> dict:
    """Show a note, folder or indexed source in the OS file manager."""
    settings = settings or get_settings()
    _open_in_os(_existing_source(relpath, settings), reveal=True)
    return {"revealed": relpath}


def open_external(relpath: str, settings: Settings | None = None) -> dict:
    """Open an approved vault or indexed external source in its default app."""
    settings = settings or get_settings()
    p = _existing_source(relpath, settings)
    _open_in_os(p)
    return {"opened": str(p)}


_PDF_CSS = """
body { font-family: sans-serif; font-size: 11pt; line-height: 1.5; color: #111; }
h1 { font-size: 20pt; } h2 { font-size: 15pt; } h3 { font-size: 12pt; }
code { background: #f0f0f0; padding: 1px 3px; }
pre { background: #f5f5f5; padding: 8px; }
blockquote { border-left: 3px solid #ccc; margin-left: 0; padding-left: 10px; color: #555; }
table { border-collapse: collapse; } td, th { border: 1px solid #ccc; padding: 4px 8px; }
"""


def export_pdf(relpath: str, settings: Settings | None = None) -> dict:
    """Render the note's Markdown to a PDF under StudyCopilot/Exports/."""
    import fitz  # PyMuPDF
    import markdown as md

    settings = settings or get_settings()
    root = _vault_root(settings)
    p = assert_workspace_readable(root / relpath, settings)
    raw = p.read_text(encoding="utf-8", errors="replace")
    try:
        body = frontmatter.loads(raw).content
    except Exception:
        body = raw
    html_body = md.markdown(body, extensions=["extra", "sane_lists", "tables"])
    html = f"<html><head><style>{_PDF_CSS}</style></head><body><h1>{p.stem}</h1>{html_body}</body></html>"

    out = root / "StudyCopilot" / "Exports" / f"{p.stem}.pdf"
    out.parent.mkdir(parents=True, exist_ok=True)

    story = fitz.Story(html=html)
    writer = fitz.DocumentWriter(str(out))
    mediabox = fitz.paper_rect("a4")
    where = mediabox + (50, 50, -50, -50)
    more = 1
    while more:
        dev = writer.begin_page(mediabox)
        more, _ = story.place(where)
        story.draw(dev)
        writer.end_page()
    writer.close()
    logger.info("Exported PDF %s -> %s", relpath, out)
    return {"pdf": str(out)}


def build_graph(settings: Settings | None = None) -> dict:
    settings = settings or get_settings()
    index, outlinks = _link_graph(settings)

    nodes: dict[str, dict] = {}
    edges: list[dict] = []
    for rel, links in outlinks.items():
        folder = rel.split("/")[0] if "/" in rel else ""
        nodes.setdefault(
            rel,
            {"id": rel, "title": Path(rel).stem, "folder": folder, "degree": 0},
        )
        for link in links:
            target_rel = index.get(link.lower())
            if target_rel and target_rel != rel:
                edges.append({"source": rel, "target": target_rel})

    for e in edges:
        nodes[e["source"]]["degree"] += 1
        if e["target"] in nodes:
            nodes[e["target"]]["degree"] += 1

    return {
        "nodes": list(nodes.values()),
        "edges": edges,
        "stats": {"notes": len(nodes), "links": len(edges)},
    }


def search_notes(
    query: str, settings: Settings | None = None, limit: int = 30
) -> list[dict]:
    settings = settings or get_settings()
    q = query.lower().strip()
    out: list[dict] = []
    for _, rel in _iter_notes(settings):
        if not q or q in rel.lower():
            out.append({"path": rel, "title": Path(rel).stem})
            if len(out) >= limit:
                break
    return out
