"""Backend process of the one-click launcher (started by launcher.ps1).

    python scripts/launcher_backend.py <port> <log file>

Claims the port before loading the app, which takes much longer. The launcher
can then open the window at once: its first request waits in the socket's queue
instead of being refused, so the browser and the backend start side by side.
"""

from __future__ import annotations

import gc
import os
import socket
import sys
import threading

import module_cache

ROOT = module_cache.ROOT
MODULE_CACHE = os.path.join(ROOT, "data", "startup-modules.bin")


def _log_to(path: str) -> None:
    """Send everything, native crashes included, to the log file."""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
    os.dup2(fd, 1)
    os.dup2(fd, 2)
    sys.stdout = sys.stderr = open(1, "w", encoding="utf-8", errors="replace", buffering=1, closefd=False)


def _claim_port(port: int) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if sys.platform == "win32":
        # Without this another program could bind the same port on Windows.
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    sock.bind(("127.0.0.1", port))
    sock.listen(128)
    return sock


def main() -> None:
    port, log = int(sys.argv[1]), sys.argv[2]
    _log_to(log)
    sock = _claim_port(port)
    sys.path[0] = ROOT  # was scripts/, whose sync.py etc. are not for importing

    # Start the sync, the vault index and other background work after the first page.
    os.environ.setdefault("STUDY_COPILOT_WARMUP_DELAY", "2")
    # Skips opening the metadata of every installed package to look for plugins.
    os.environ.setdefault("PYDANTIC_DISABLE_PLUGINS", "__all__")
    gc.disable()  # nearly everything created while importing stays alive

    module_cache.install(MODULE_CACHE)

    import uvicorn

    from app.main import app

    gc.freeze()
    gc.enable()
    # Well after the first page: save the modules it took for the next start.
    save = threading.Timer(6, module_cache.refresh, (MODULE_CACHE, list(sys.modules)))
    save.daemon = True
    save.start()
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning", ws="none"))
    server.run(sockets=[sock])


if __name__ == "__main__":
    main()
