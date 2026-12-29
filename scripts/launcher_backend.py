"""The one-click launcher and its backend, in one Python process (Windows).

``launch()`` (from launcher.pyw, the desktop shortcut) is the normal start:

1. Claim the port. That takes a moment, loading the app much longer, so the
   window can open right away: its first request waits in the socket's queue.
2. Open the app window (Microsoft Edge or Chrome "app mode").
3. Load the app and serve it, interface included.
4. When the window is closed, stop and run one vault sync.

Anything unusual goes to launcher.ps1: it rebuilds an outdated interface, opens
another window when the app is already running, and explains what is wrong.
It then runs the backend from here as ``launcher_backend.py <port> <log file>``.

Start-up time matters; measure it with scripts/bench_startup.py. Imports that
are not needed before the window opens belong further down.
"""

from __future__ import annotations

import os
import socket
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS = os.path.join(ROOT, "scripts")
DATA = os.path.join(ROOT, "data")
FRONTEND = os.path.join(ROOT, "frontend")
WEB_DIR = os.path.join(FRONTEND, "dist-web")
PROFILE = os.path.join(DATA, "app-window")
BACKEND_LOG = os.path.join(DATA, "launcher-backend.log")
MODULE_CACHE = os.path.join(DATA, "startup-modules.bin")
PORT = 8767  # also in launcher.ps1
_NO_WINDOW = 0x08000000  # subprocess.CREATE_NO_WINDOW


def _log(message: str) -> None:
    with open(os.path.join(DATA, "launcher.log"), "a", encoding="utf-8") as file:
        file.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {message}\n")


def _output_to(path: str) -> None:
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


def _save_module_cache() -> None:
    import module_cache

    time.sleep(1.5)  # the first page is up, the background warm-up has not begun
    names = list(sys.modules)
    time.sleep(5)
    module_cache.refresh(MODULE_CACHE, names)


def _load_server():
    """Import the app and return a uvicorn server for it (the slow part)."""
    import gc
    import threading

    import module_cache

    # Not scripts/, whose sync.py, embed.py etc. are not for importing.
    sys.path[:] = [ROOT] + [path for path in sys.path if path not in (ROOT, SCRIPTS)]
    # Start the sync, the vault index and other background work after the first page.
    os.environ.setdefault("STUDY_COPILOT_WARMUP_DELAY", "2")
    os.environ.setdefault("STUDY_COPILOT_WEB_DIR", WEB_DIR)
    # Skips opening the metadata of every installed package to look for plugins.
    os.environ.setdefault("PYDANTIC_DISABLE_PLUGINS", "__all__")
    gc.disable()  # nearly everything created while importing stays alive
    module_cache.install(MODULE_CACHE)

    import pydantic

    # Build validators when they are first used. FastAPI alone defines dozens of
    # models for its /docs page. (Routes still build and check theirs right away.)
    pydantic.BaseModel.model_config = pydantic.ConfigDict(defer_build=True)

    import uvicorn

    from app.main import app

    gc.freeze()
    gc.enable()
    threading.Thread(target=_save_module_cache, name="module-cache", daemon=True).start()
    return uvicorn.Server(uvicorn.Config(app, log_level="warning", ws="none", timeout_graceful_shutdown=2))


# ---- the normal start -------------------------------------------------------


def _interface_outdated() -> bool:
    """True when the interface's source is newer than its build (or none exists)."""

    def newest(path: str) -> float:
        times = [0.0]
        with os.scandir(path) as entries:
            for entry in entries:
                times.append(newest(entry.path) if entry.is_dir() else entry.stat().st_mtime)
        return max(times)

    try:
        built = os.path.getmtime(os.path.join(WEB_DIR, "index.html"))
        sources = [newest(os.path.join(FRONTEND, name)) for name in ("src", "public")]
        sources += [os.path.getmtime(os.path.join(FRONTEND, name)) for name in ("index.html", "package.json", "vite.config.ts")]
    except OSError:
        return True
    return max(sources) > built


def _find_browser() -> str | None:
    for program in (r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe"):
        for variable in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"):
            path = os.path.join(os.environ.get(variable, ""), program)
            if os.path.isfile(path):
                return path
    return None


def _wait_until_closed(browser) -> None:
    """Return when no window of our browser profile is open any more."""
    browser.wait()
    # It ends at once if that profile was still open: the running browser takes
    # over the window. Browsers keep this file for as long as they use a profile.
    while os.path.exists(os.path.join(PROFILE, "lockfile")):
        time.sleep(1)


def _hand_over() -> None:
    """Let launcher.ps1 deal with it."""
    import subprocess

    powershell = os.path.join(os.environ["SystemRoot"], r"System32\WindowsPowerShell\v1.0\powershell.exe")
    subprocess.Popen(
        [powershell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", os.path.join(SCRIPTS, "launcher.ps1")],
        cwd=ROOT,
        creationflags=_NO_WINDOW,
    )


def launch() -> None:
    os.chdir(ROOT)
    os.makedirs(PROFILE, exist_ok=True)
    browser_path = _find_browser()
    if browser_path is None or _interface_outdated():
        return _hand_over()
    try:
        sock = _claim_port(PORT)
    except OSError:  # already running, or another program has the port
        return _hand_over()

    import subprocess

    browser = None
    try:
        _output_to(BACKEND_LOG)
        browser = subprocess.Popen(
            [
                browser_path,
                f"--app=http://127.0.0.1:{PORT}/",
                f"--user-data-dir={PROFILE}",
                "--no-first-run",
                "--no-default-browser-check",
                "--window-size=1400,900",
            ]
        )
        _log(f"Opened app window with {browser_path}")
        server = _load_server()

        def stop_when_closed() -> None:
            _wait_until_closed(browser)
            _log("App window closed")
            server.should_exit = True

        import threading

        threading.Thread(target=stop_when_closed, name="app-window", daemon=True).start()
        server.run(sockets=[sock])
        if not server.started:
            raise RuntimeError("The backend stopped while starting.")
    except BaseException as exc:  # noqa: BLE001 - there is no console to show it
        import ctypes
        import traceback

        traceback.print_exc()
        _log(f"ERROR {exc!r}")
        if browser is not None:
            browser.terminate()  # a window without a backend is no use
        ctypes.windll.user32.MessageBoxW(
            None, f"Study Copilot could not start.\n\n{exc}\n\nDetails: {BACKEND_LOG}", "Study Copilot", 0x10
        )
        os._exit(1)

    # Same as the packaged app: one vault sync after closing. It waits for this
    # process to let go of the port.
    subprocess.Popen([sys.executable, os.path.join(SCRIPTS, "sync_standalone.py"), "--on-close"], cwd=ROOT, creationflags=_NO_WINDOW)
    _log("Stopped; started sync-on-close")
    os._exit(0)  # don't wait for unfinished background jobs


# ---- started by launcher.ps1 --------------------------------------------------


def main() -> None:
    port, log = int(sys.argv[1]), sys.argv[2]
    _output_to(log)
    sock = _claim_port(port)
    _load_server().run(sockets=[sock])


if __name__ == "__main__":
    main()
