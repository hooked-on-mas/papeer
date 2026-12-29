"""The one lock around MuPDF, apart from the PDF engine so that taking it does not load the engine."""
from __future__ import annotations

import threading

# MuPDF must not be called concurrently from the UI and background jobs.
PDF_LOCK = threading.RLock()
