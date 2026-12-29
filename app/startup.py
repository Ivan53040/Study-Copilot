"""Keeps background start-up work out of the way of the first page."""

from __future__ import annotations

import importlib
import os

from app.logging_config import get_logger

logger = get_logger("startup")

# Loaded on first use instead of at start-up. Preloading them once the page is
# up keeps the first question, search or PDF as fast as the later ones.
_HEAVY_MODULES = ("httpx", "numpy", "fitz", "pptx", "ruamel.yaml")


def warmup_delay() -> float:
    """Seconds to wait before syncing, indexing and preloading.

    That work competes with the first page for the same Python interpreter, so
    the one-click launcher sets this. Elsewhere it starts right away.
    """
    try:
        return max(0.0, float(os.environ.get("STUDY_COPILOT_WARMUP_DELAY", "0")))
    except ValueError:
        return 0.0


def preload_heavy_modules() -> None:
    for name in _HEAVY_MODULES:
        try:
            importlib.import_module(name)
        except Exception:  # noqa: BLE001 - whoever needs it reports the error
            logger.exception("Preloading %s failed", name)
