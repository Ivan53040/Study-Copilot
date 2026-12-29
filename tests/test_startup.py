"""The launcher's start-up shortcuts must never run old code or skip a sync."""

from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from app.config.settings import Settings, SyncConfig, VaultConfig
from app.sync import scheduler as scheduler_module
from app.sync.gate import vault_write_gate

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"

# Imports app.thing (through the cache when it is usable) and saves the cache.
_START = """
import sys
sys.path[:0] = [{root!r}, {scripts!r}]
import module_cache
module_cache.install({cache!r})
import app.thing, app.other
used = type(app.thing.__spec__.loader) is module_cache._Loader
print(app.thing.VALUE, app.thing.__file__ == {source!r}, used, module_cache.refresh({cache!r}, list(sys.modules)))
"""


@pytest.fixture
def start(tmp_path):
    """Run one "start" of a tiny app in its own Python process."""
    for name in ("app", "scripts"):
        (tmp_path / name).mkdir()
    (tmp_path / "scripts" / "module_cache.py").write_bytes((SCRIPTS / "module_cache.py").read_bytes())
    (tmp_path / "app" / "__init__.py").touch()
    (tmp_path / "app" / "other.py").touch()
    source = tmp_path / "app" / "thing.py"
    source.write_text("VALUE = 'one'\n", encoding="utf-8")
    cache = tmp_path / "startup-modules.bin"
    env = {k: v for k, v in os.environ.items() if k != "PYTHONDONTWRITEBYTECODE"}
    code = _START.format(root=str(tmp_path), scripts=str(tmp_path / "scripts"), cache=str(cache), source=str(source))

    def run() -> list[str]:
        done = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env=env)
        assert done.returncode == 0, done.stderr
        return done.stdout.split()

    run.source, run.cache = source, cache
    return run


def test_second_start_uses_the_cache(start):
    assert start() == ["one", "True", "False", "True"]  # imported normally, saved
    assert start() == ["one", "True", "True", "False"]  # from the cache, nothing to save


def test_edited_app_file_is_never_served_from_the_cache(start):
    start()
    start.source.write_text("VALUE = 'changed'\n", encoding="utf-8")
    assert start() == ["changed", "True", "False", "True"]
    assert start() == ["changed", "True", "True", "False"]


@pytest.mark.parametrize("content", [b"", b"not a cache", b"\xe9\x01"])
def test_unreadable_cache_is_ignored_and_replaced(start, content):
    start()
    start.cache.write_bytes(content)
    assert start() == ["one", "True", "False", "True"]
    assert start() == ["one", "True", "True", "False"]


def test_cache_of_other_packages_is_ignored(start):
    import marshal

    start()
    fingerprint, modules = marshal.loads(start.cache.read_bytes())
    start.cache.write_bytes(marshal.dumps((fingerprint[:-1] + ((),), modules)))
    assert start()[2:] == ["False", "True"]


def _scheduler(tmp_path) -> scheduler_module.SyncScheduler:
    sync = SyncConfig(enabled=True, icloud_root=tmp_path / "icloud", mode="twoway")
    return scheduler_module.SyncScheduler(Settings(vault=VaultConfig(root=tmp_path / "vault"), sync=sync))


def test_write_during_the_startup_delay_still_waits_for_the_sync(tmp_path, monkeypatch):
    monkeypatch.setenv("STUDY_COPILOT_WARMUP_DELAY", "0.4")
    events: list[str] = []
    monkeypatch.setattr(scheduler_module, "run_sync", lambda _settings: events.append("sync"))
    scheduler = _scheduler(tmp_path)
    scheduler.run_once_in_background()
    time.sleep(0.1)  # the delay has begun, the sync has not
    assert events == []

    def write() -> None:
        with vault_write_gate(timeout=5):
            events.append("write")

    writer = threading.Thread(target=write)
    writer.start()
    writer.join(timeout=5)
    assert events == ["sync", "write"]


def test_closing_during_the_startup_delay_skips_the_sync(tmp_path, monkeypatch):
    monkeypatch.setenv("STUDY_COPILOT_WARMUP_DELAY", "30")
    monkeypatch.setattr(scheduler_module, "run_sync", lambda _settings: pytest.fail("synced"))
    scheduler = _scheduler(tmp_path)
    scheduler.run_once_in_background()
    started = time.monotonic()
    scheduler.stop()
    assert time.monotonic() - started < 3
    assert scheduler.last_run_at is None
