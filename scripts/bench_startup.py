"""Measure how long the one-click launcher takes to show a usable app (Windows).

Runs the real launcher exactly like the desktop shortcut does, but inside a sandbox: copies of the vault, the "iCloud" folder, the database
and the app-window profile, on another port. Nothing real is synced or edited
(opening the app normally runs a two-way sync of your notes).

The clock starts when the launcher is spawned and stops when the page reports:

* ``shell`` - the chat box is on screen and accepts typing;
* ``ready`` - and /health, /conversations and /settings have answered, so the
  sidebar and model name are filled in. This is the number to optimise.

    python scripts/bench_startup.py                      # this checkout, 3 runs
    python scripts/bench_startup.py --source . ../old    # compare, interleaved
    python scripts/bench_startup.py --work DIR           # keep the sandbox for reuse
"""

from __future__ import annotations

import argparse
import hashlib
import http.server
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parents[1]
PORT = 18767
BEACON_PORT = 18768  # fixed, so a page cached by an earlier run still reports here
POWERSHELL = Path(os.environ["SystemRoot"], "System32/WindowsPowerShell/v1.0/powershell.exe")

# Added to the sandbox's index.html only. setTimeout (not just
# requestAnimationFrame) so a covered window still reports.
_BEACON = """<script>
(() => {
  const need = ["/health", "/conversations", "/settings"], sent = {};
  const painted = (fn) => { let done = 0; const go = () => done++ || fn();
    requestAnimationFrame(() => setTimeout(go)); setTimeout(go, 60); };
  const send = (key) => { if (sent[key]) return; sent[key] = 1;
    const nav = performance.getEntriesByType("navigation")[0];
    fetch(`http://127.0.0.1:%d/?k=${key}&page=${performance.now()}&html=${nav.responseStart}`, { mode: "no-cors" }); };
  const tick = () => {
    const box = document.querySelector(".composer textarea");
    if (box && !box.disabled) {
      painted(() => send("shell"));
      const ok = performance.getEntriesByType("resource").filter((e) => e.responseStatus === 200)
        .map((e) => new URL(e.name).pathname);
      if (need.every((path) => ok.includes(path))) return painted(() => send("ready"));
    }
    setTimeout(tick, 10);
  };
  tick();
})();
</script>"""


def _robocopy(src: Path, dst: Path, *extra: str) -> None:
    code = subprocess.run(
        ["robocopy", str(src), str(dst), "/E", "/MT:16", "/R:0", "/W:0", "/XJ", *extra],
        stdout=subprocess.DEVNULL,
    ).returncode
    if code >= 8:
        # e.g. a locked file; the copy is still good enough to measure with.
        print(f"note: robocopy {src.name} finished with code {code}")


def _build_fixture(work: Path) -> Path:
    """Shared copies of the user's data (built once per work folder)."""
    import yaml

    fixture = work / "fixture"
    if (fixture / "done").exists():
        return fixture
    config = yaml.safe_load((ROOT / "config.yaml").read_text(encoding="utf-8"))
    vault = Path(config["vault"]["root"]).expanduser()
    _robocopy(vault, fixture / "vault")
    _robocopy(vault, fixture / "icloud")  # in step with the vault: nothing to copy
    config["vault"]["root"] = str(fixture / "vault")
    config["external_sources"] = []
    config["database_url"] = "sqlite:///./data/study_copilot.db"
    if config.get("sync", {}).get("enabled"):
        config["sync"]["icloud_root"] = str(fixture / "icloud")
    (fixture / "config.yaml").write_text(yaml.safe_dump(config), encoding="utf-8")

    data = fixture / "data"
    data.mkdir()
    for name in ("study_copilot.db", "sync_state.json"):
        if (ROOT / "data" / name).exists():
            shutil.copy2(ROOT / "data" / name, data / name)

    def digest(root: Path) -> str:
        return hashlib.sha1(str(root.resolve()).encode("utf-8")).hexdigest()[:12]

    links = ROOT / "data" / f"vault_note_links_{digest(vault)}.json"
    if links.exists():
        shutil.copy2(links, data / f"vault_note_links_{digest(fixture / 'vault')}.json")
    if (ROOT / "data" / "app-window").exists():
        _robocopy(ROOT / "data" / "app-window", data / "app-window")
    (fixture / "done").touch()
    return fixture


def _build_sandbox(work: Path, fixture: Path, source: Path, index: int) -> Path:
    """A runnable copy of one checkout. The code is refreshed on every call."""
    box = work / f"box{index}"
    if not (box / "data").exists():
        _robocopy(fixture / "data", box / "data")
    for name in ("app", "scripts"):
        shutil.rmtree(box / name, ignore_errors=True)
        shutil.copytree(source / name, box / name)
    front = box / "frontend"
    shutil.rmtree(front, ignore_errors=True)
    for name in ("src", "public", "dist-web"):
        shutil.copytree(source / "frontend" / name, front / name)
    for name in ("index.html", "package.json", "vite.config.ts"):
        shutil.copy2(source / "frontend" / name, front / name)
    icon = Path("src-tauri/icons/icon.ico")
    (front / icon.parent).mkdir(parents=True)
    shutil.copy2(source / "frontend" / icon, front / icon)
    shutil.copy2(fixture / "config.yaml", box / "config.yaml")

    page = front / "dist-web" / "index.html"
    built = page.stat()
    html = page.read_text(encoding="utf-8")
    page.write_text(html.replace("<head>", "<head>" + _BEACON % BEACON_PORT, 1), encoding="utf-8")
    os.utime(page, ns=(built.st_atime_ns, built.st_mtime_ns))  # or it would look out of date

    for name in ("launcher.ps1", "launcher_backend.py"):
        launcher = box / "scripts" / name
        if launcher.exists():
            text = launcher.read_text(encoding="utf-8")
            launcher.write_text(re.sub(r"(?m)^(\$?port\s*=\s*)8767", rf"\g<1>{PORT}", text, flags=re.I), encoding="utf-8")

    venv = box / ".venv"
    if not venv.exists():
        subprocess.run(["cmd", "/c", "mklink", "/J", str(venv), str(ROOT / ".venv")], check=True, stdout=subprocess.DEVNULL)
    return box


def _stop(box: Path) -> None:
    """Close everything started from the sandbox (matched by its unique path)."""
    script = f"""
$box = '{box}'.ToLower()
function Mine {{ Get-CimInstance Win32_Process | Where-Object {{ $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.ToLower().Contains($box) }} }}
$all = @(Mine)
# Launcher and backend first, so closing the window doesn't start a sync.
$all | Where-Object Name -notin 'msedge.exe','chrome.exe' | ForEach-Object {{ taskkill /PID $_.ProcessId /F 2>$null | Out-Null }}
Get-NetTCPConnection -State Listen -LocalPort {PORT} -ErrorAction SilentlyContinue | ForEach-Object {{ taskkill /PID $_.OwningProcess /F 2>$null | Out-Null }}
# The window closes normally (a killed browser starts differently next time).
$browser = @(Get-Process msedge,chrome -ErrorAction SilentlyContinue | Where-Object {{ $all.ProcessId -contains $_.Id }})
$browser | Where-Object MainWindowHandle -ne 0 | ForEach-Object {{ [void]$_.CloseMainWindow() }}
$browser | Wait-Process -Timeout 3 -ErrorAction SilentlyContinue
$browser | Where-Object {{ -not $_.HasExited }} | Stop-Process -Force -ErrorAction SilentlyContinue
"""
    subprocess.run([str(POWERSHELL), "-NoProfile", "-Command", script], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


class _Beacons(http.server.BaseHTTPRequestHandler):
    seen: dict[str, tuple[float, dict]] = {}
    changed = threading.Condition()

    def do_GET(self):  # noqa: N802
        now = time.perf_counter()
        query = {key: values[0] for key, values in parse_qs(urlparse(self.path).query).items()}
        with self.changed:
            self.seen.setdefault(query.get("k", "?"), (now, query))
            self.changed.notify_all()
        self.send_response(204)
        self.end_headers()

    def log_message(self, *_args):
        pass


def _environment(box: Path) -> dict[str, str]:
    """This process's environment, with only the sandbox's app settings.

    An inherited STUDY_COPILOT_CONFIG would make the app open, and sync, the
    real vault.
    """
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith("STUDY_COPILOT_")}
    return {**env, "STUDY_COPILOT_CONFIG": str(box / "config.yaml")}


def _run_once(box: Path, timeout: float, stay_open: float = 0) -> dict[str, float]:
    _Beacons.seen.clear()
    options: dict = {}
    if (box / "scripts" / "launcher.pyw").exists():
        command = [str(box / ".venv/Scripts/pythonw.exe"), str(box / "scripts" / "launcher.pyw")]
    else:  # versions before launcher.pyw
        command = [str(POWERSHELL), "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", str(box / "scripts" / "launcher.ps1")]
        startup = subprocess.STARTUPINFO()
        startup.dwFlags = subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 7  # minimised, like the shortcut
        options = {"startupinfo": startup, "creationflags": subprocess.CREATE_NEW_CONSOLE}
    started = time.perf_counter()
    subprocess.Popen(command, cwd=box, env=_environment(box), **options)
    try:
        with _Beacons.changed:
            if not _Beacons.changed.wait_for(lambda: "ready" in _Beacons.seen, timeout):
                log = (box / "data" / "launcher-backend.log")
                raise SystemExit(f"No 'ready' after {timeout:.0f}s.\n{log.read_text(errors='replace') if log.exists() else ''}")
        at, query = _Beacons.seen["ready"]
        time.sleep(stay_open)
        opened = at - float(query["page"]) / 1000  # when the window began loading the page
        return {
            "window": round((opened - started) * 1000),
            "html": round((opened - started) * 1000 + float(query["html"])),
            "shell": round((_Beacons.seen["shell"][0] - started) * 1000),
            "ready": round((at - started) * 1000),
        }
    finally:
        _stop(box)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--source", nargs="+", type=Path, default=[ROOT], help="checkouts to measure")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--work", type=Path, help="sandbox folder to keep and reuse")
    parser.add_argument("--timeout", type=float, default=25)
    args = parser.parse_args()
    if sys.platform != "win32":
        sys.exit("The launcher is Windows only.")

    work = args.work.resolve() if args.work else Path(tempfile.mkdtemp(prefix="study-copilot-bench-"))
    work.mkdir(parents=True, exist_ok=True)
    server = http.server.ThreadingHTTPServer(("127.0.0.1", BEACON_PORT), _Beacons)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    boxes: list[Path] = []
    try:
        fixture = _build_fixture(work)
        for index, source in enumerate(args.source):
            boxes.append(_build_sandbox(work, fixture, source.resolve(), index))
        results: list[list[dict]] = [[] for _ in boxes]
        for run in range(args.runs + 1):  # the first round only warms caches
            for index, box in enumerate(boxes):
                # Long enough for the app to save its start-up caches.
                caches = (box / "scripts" / "module_cache.py").exists()
                timing = _run_once(box, args.timeout, stay_open=9 if caches and not run else 0)
                print(f"{args.source[index]} {'warm-up' if run == 0 else f'run {run}'}: {json.dumps(timing)}", flush=True)
                if run:
                    results[index].append(timing)
        for source, timings in zip(args.source, results):
            median = {key: round(statistics.median(t[key] for t in timings)) for key in timings[0]}
            print(f"MEDIAN {source}: {json.dumps(median)}")
    finally:
        server.shutdown()
        if not args.work:
            for box in boxes:
                if (box / ".venv").exists():
                    os.rmdir(box / ".venv")  # the junction only, never what it points to
            shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
