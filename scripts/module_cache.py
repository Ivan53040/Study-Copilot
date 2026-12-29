"""One file with the compiled modules the app needs to start.

Importing about 600 small .pyc files costs more in opening them (Windows
virus-scans each one) than in running them. The launcher's backend loads them
from ``data/startup-modules.bin`` instead, which halves its start-up.

The file only ever repeats what is in ``__pycache__``:

* it is ignored when Python, this folder or any installed package changed;
* an edited file of the app itself is noticed the way Python does it (time and
  size of the source) and imported normally;
* anything missing or stale is imported normally, and ``refresh`` then writes a
  new file for the next start. Deleting it is always safe.
"""

from __future__ import annotations

import marshal
import os
import sys
from importlib.machinery import ModuleSpec, SourceFileLoader

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_APP = os.path.join(ROOT, "app") + os.sep
_FORMAT = 1

# name -> (source path, is a package, contents of its .pyc file)
_modules: dict[str, tuple[str, bool, bytes]] = {}


def _fingerprint() -> tuple:
    """Changes whenever Python or an installed package does."""
    packages = []
    for folder in sys.path:
        if folder.endswith("site-packages"):
            with os.scandir(folder) as entries:
                packages += [(e.name, os.stat(e.path).st_mtime_ns) for e in entries if e.name.endswith((".dist-info", ".pth"))]
    return (_FORMAT, sys.version, sys.prefix, sys.base_prefix, ROOT, tuple(sorted(packages)))


def _is_current(path: str, pyc: bytes) -> bool:
    """Same check as Python's own for .pyc files (source time and size)."""
    try:
        source = os.stat(path)
    except OSError:
        return False
    return (
        pyc[4:8] == b"\0\0\0\0"  # a time-based .pyc
        and int.from_bytes(pyc[8:12], "little") == int(source.st_mtime) & 0xFFFFFFFF
        and int.from_bytes(pyc[12:16], "little") == source.st_size & 0xFFFFFFFF
    )


class _Loader(SourceFileLoader):
    """A normal source loader, except that the compiled code is at hand."""

    def get_code(self, fullname):
        return marshal.loads(memoryview(_modules[fullname][2])[16:])


class _Finder:
    @staticmethod
    def find_spec(name, path=None, target=None):
        entry = _modules.get(name)
        if entry is None:
            return None
        source, is_package, pyc = entry
        if source.startswith(_APP) and not _is_current(source, pyc):
            del _modules[name]
            return None
        spec = ModuleSpec(name, _Loader(name, source), origin=source, is_package=is_package)
        spec.has_location = True
        if is_package:
            spec.submodule_search_locations = [os.path.dirname(source)]
        return spec


def install(path: str) -> None:
    """Import from the cache file at ``path`` where it is up to date."""
    try:
        with open(path, "rb") as file:
            fingerprint, modules = marshal.loads(file.read())
        if fingerprint != _fingerprint():
            return
    except (OSError, ValueError, EOFError, TypeError):
        return  # none yet, or unreadable
    _modules.update(modules)
    sys.meta_path.insert(0, _Finder)


def refresh(path: str, names: list[str]) -> bool:
    """Write the cache file again if one of the modules ``names`` was not in it."""
    found, complete = {}, True
    for name in names:
        spec = getattr(sys.modules.get(name), "__spec__", None)
        if spec is None or spec.name != name or not isinstance(spec.loader, SourceFileLoader):
            continue  # built in, frozen or a binary extension
        if name in _modules:
            found[name] = _modules[name]
            continue
        try:
            with open(spec.cached, "rb") as file:
                pyc = file.read()
        except (OSError, TypeError):
            continue  # Python could not save the compiled file
        if _is_current(spec.origin, pyc):
            found[name] = (spec.origin, spec.submodule_search_locations is not None, pyc)
            complete = False
    if complete:
        return False
    temporary = f"{path}.{os.getpid()}.tmp"
    with open(temporary, "wb") as file:
        file.write(marshal.dumps((_fingerprint(), found)))
    os.replace(temporary, path)
    return True
