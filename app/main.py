"""FastAPI application entrypoint."""

from __future__ import annotations

import os
import threading
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app import __version__
from app.api import (
    chat,
    courses,
    deep_ask,
    exams,
    health,
    ingest,
    jobs,
    lectures,
    notes,
    plans,
    quizzes,
    search,
    settings,
    study_sets,
    sync,
    today,
    transformations,
    vault,
    voice_notes,
    wiki,
)
from app.config.settings import get_settings
from app.database.db import init_db
from app.logging_config import get_logger
from app.startup import preload_heavy_modules, warmup_delay
from app.sync.scheduler import SyncScheduler
from app.vault import index as vault_index
from app.vault.service import warm_note_cache

logger = get_logger("app")


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Starting Study Copilot %s", __version__)
    init_db()

    settings = get_settings()
    app.state.sync_scheduler = None
    if settings.sync.enabled:
        scheduler = SyncScheduler(settings)
        app.state.sync_scheduler = scheduler
        # Reconcile the local and cloud vaults in the background so the app
        # opens instantly. Failures are recorded by the scheduler and do not
        # prevent startup; vault writes wait for the run through the shared
        # lock in app.sync.gate.
        scheduler.run_once_in_background()
        if settings.sync.run_in_app:
            scheduler.start()
    stopping = threading.Event()
    delay = warmup_delay()
    # Keep an in-memory index of the vault, refreshed by a file watcher, so
    # tree / note / search requests never walk the disk (Obsidian-style).
    if not delay:
        vault_index.enable(settings)

    def warm_up() -> None:
        if delay:
            if stopping.wait(delay):
                return
            vault_index.enable(settings)
        # Fill the note/link cache so the first open is instant.
        warm_note_cache(settings)
        preload_heavy_modules()

    threading.Thread(target=warm_up, name="warm-up", daemon=True).start()
    try:
        yield
    finally:
        stopping.set()
        vault_index.disable()
        if app.state.sync_scheduler is not None:
            app.state.sync_scheduler.stop()


def create_app() -> FastAPI:
    app = FastAPI(
        title="Study Copilot",
        version=__version__,
        description="Local-first AI study assistant over an Obsidian vault.",
        lifespan=lifespan,
    )
    # Local-first app: allow the Vite dev server (localhost/127.0.0.1, any port)
    # AND the packaged Tauri webview, whose origin is tauri://localhost /
    # http(s)://tauri.localhost.
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=(
            r"^(tauri://localhost|https?://(localhost|127\.0\.0\.1|tauri\.localhost)(:\d+)?)$"
        ),
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.include_router(health.router)
    app.include_router(ingest.router)
    app.include_router(jobs.router)
    app.include_router(courses.router)
    app.include_router(study_sets.router)
    app.include_router(lectures.router)
    app.include_router(search.router)
    app.include_router(deep_ask.router)
    app.include_router(chat.router)
    app.include_router(notes.router)
    app.include_router(quizzes.router)
    app.include_router(plans.router)
    app.include_router(exams.router)
    app.include_router(vault.router)
    app.include_router(sync.router)
    app.include_router(transformations.router)
    app.include_router(voice_notes.router)
    app.include_router(wiki.router)
    app.include_router(settings.router)
    app.include_router(today.router)

    # One-click launcher mode (scripts/launcher.ps1): also serve the built
    # interface from this same origin. Mounted last, so API routes always win.
    web_dir = os.environ.get("STUDY_COPILOT_WEB_DIR")
    if web_dir and os.path.isfile(os.path.join(web_dir, "index.html")):
        app.mount("/", _WebFiles(directory=web_dir, html=True), name="web")
    return app


class _WebFiles(StaticFiles):
    """Built interface files with cache rules that survive rebuilds.

    Pages (index.html) are always re-checked, so a rebuilt interface shows on
    the next start instead of an old cached copy. Files under assets/ have the
    build hash in their name and never change, so they may be cached for good.
    """

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if path.replace("\\", "/").startswith("assets/"):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        else:
            response.headers["Cache-Control"] = "no-cache"
        return response


app = create_app()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app.main:app", host="127.0.0.1", port=8765, reload=True)
