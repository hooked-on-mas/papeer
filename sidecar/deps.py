"""Shared runtime state and helpers for the sidecar routes.

Routes reach the job manager, settings, the edit database and AI connections through this
module (as `deps.<name>`, looked up at call time, so tests can replace them), which
keeps the rules for combining saved settings, unsaved dialog values and the session
API key in one place.
"""
from __future__ import annotations

from dataclasses import replace
import hmac
import os
from pathlib import Path
import sys
import threading
from typing import Any, Callable

from fastapi import Header, HTTPException, Query, status

from papeer.core.config import Settings, api_key_from_env
from papeer.core.paths import app_env, data_directory
from papeer.providers import ProviderBackend, create_provider
from sidecar.lifecycle.job_types import JobKind, JobStarted
from sidecar.lifecycle.jobs import JobManager
from sidecar.schemas.settings import ProviderActionRequest

job_manager = JobManager()

# Entered in the settings dialog or given at launch; kept only while the app runs.
_runtime_api_key: str = api_key_from_env()

# --- Access ---
#
# Every route except /health needs the token that Tauri hands the sidecar at launch (PAPEER_TOKEN).
# Without one the sidecar refuses to start, and a request is refused, unless the developer asked for
# an unauthenticated server with PAPEER_DEV_NO_AUTH=1; a packaged sidecar never honours that flag.

# A new flag, so unlike the other variables it has no PAPERDESK_* spelling.
DEV_NO_AUTH = "PAPEER_DEV_NO_AUTH"


def get_auth_token() -> str | None:
    return app_env("TOKEN") or None


def auth_disabled() -> bool:
    """True only for a development server started without a token on purpose."""
    if get_auth_token() or getattr(sys, "frozen", False):
        return False
    return os.environ.get(DEV_NO_AUTH) == "1"


def token_matches(provided: str | None) -> bool:
    """Whether a request may pass; compared in constant time so the token cannot be guessed byte by byte."""
    if auth_disabled():
        return True
    expected = get_auth_token()
    if not expected or not provided:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


def provided_token(authorization: str | None, token: str | None) -> str | None:
    """The token a request carries: the Authorization header, else the `token` query parameter."""
    # <img> tags cannot send headers, so media URLs carry the token as a query parameter.
    if authorization and authorization.startswith("Bearer "):
        return authorization[len("Bearer "):].strip()
    return token or None


def verify_token(authorization: str | None = Header(None), token: str | None = Query(None)) -> None:
    if auth_disabled():
        return
    provided = provided_token(authorization, token)
    if provided is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="認証トークンが必要です。")
    if not token_matches(provided):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="認証トークンが不正です。")


# --- Data ---

def get_data_dir() -> Path:
    return data_directory()


def get_canonical_storage_path() -> Path:
    from papeer.core.edit_storage import edit_storage_root
    return edit_storage_root(get_data_dir()) / 'content.sqlite3'


def get_edit_connection():
    from papeer.core.edit_storage import canonical_edit_connection
    return canonical_edit_connection(get_data_dir())


# --- Jobs ---

def submit_job(kind: JobKind, action: Callable[..., Any], paper_id: str | None = None) -> JobStarted:
    """Start a background job; ConcurrencyConflict (409) when it would overlap a job it must not run beside."""
    return JobStarted(job_id=job_manager.submit_job(kind, action, paper_id=paper_id).job_id)


# --- Settings and AI connections ---

def get_settings() -> Settings:
    return Settings.load(get_data_dir())


def get_settings_with_unknown_keys() -> tuple[Settings, list[str]]:
    """The settings, and the keys of settings.json this version does not know (Settings.load_with_unknown_keys)."""
    return Settings.load_with_unknown_keys(get_data_dir())


def runtime_api_key() -> str:
    return _runtime_api_key


def set_runtime_api_key(value: str) -> None:
    global _runtime_api_key
    _runtime_api_key = value


def settings_from_request(body: ProviderActionRequest | None) -> Settings:
    """Saved settings with the dialog's unsaved values applied, so login/check test what the user is editing."""
    settings = get_settings()
    if body is None:
        return settings
    values = body.model_dump(exclude_none=True, exclude={"api_key", "provider_options"})
    settings = replace(settings, **values)
    for provider, options in (body.provider_options or {}).items():
        for key, value in options.items():
            settings.set_option(provider, key, value)
    return settings


def settings_for_run(model: str | None, effort: str | None) -> Settings:
    """Saved settings with the model/effort a dialog chose for one job; ValueError for an unknown effort."""
    settings = get_settings()
    return replace(settings, model=model or settings.model, reasoning_effort=effort or settings.reasoning_effort)


def provider_for(settings: Settings | None = None, cancel: threading.Event | None = None,
                 api_key: str | None = None) -> ProviderBackend:
    """The AI connection for these settings (the saved ones by default).

    The key is the one given here (unsaved in the dialog), else the session key, else the launch environment's.
    """
    settings = settings or get_settings()
    settings = replace(settings, api_key=api_key or _runtime_api_key or settings.api_key)
    return create_provider(settings, cancel)
