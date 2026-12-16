"""
WebCure API client: talks to the WebCure VS Code extension's local HTTP API.

The API requires a token. It is read from (in order):
  1. the ``token`` argument
  2. the ``WEBCURE_TOKEN`` environment variable
  3. the ``api-token`` file in ``WEBCURE_DIR``, ``./.webcure`` or ``~/.webcure``
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests


class WebCureError(RuntimeError):
    """Raised when a WebCure tool reports an error."""

    def __init__(self, message: str, code: str = "INTERNAL", hint: Optional[str] = None,
                 response: Optional[dict] = None):
        super().__init__(f"[{code}] {message}" + (f"\nHint: {hint}" if hint else ""))
        self.code = code
        self.hint = hint
        self.response = response or {}


def _candidate_dirs() -> List[Path]:
    dirs: List[Path] = []
    env = os.environ.get("WEBCURE_DIR")
    if env:
        dirs.append(Path(env).expanduser())
    cwd = Path.cwd()
    for p in [cwd, *cwd.parents]:
        dirs.append(p / ".webcure")
    dirs.append(Path.home() / ".webcure")
    return dirs


def find_token() -> Optional[str]:
    env = os.environ.get("WEBCURE_TOKEN")
    if env:
        return env.strip()
    for d in _candidate_dirs():
        f = d / "api-token"
        if f.is_file():
            return f.read_text(encoding="utf-8").strip()
    return None


def find_port(default: int = 5678) -> int:
    env = os.environ.get("WEBCURE_PORT")
    if env:
        return int(env)
    for d in _candidate_dirs():
        f = d / "api-port"
        if f.is_file():
            try:
                return int(f.read_text(encoding="utf-8").strip())
            except ValueError:
                pass
    return default


class WebCure:
    def __init__(self, port: Optional[int] = None, host: str = "127.0.0.1",
                 token: Optional[str] = None, timeout: float = 120):
        self.base_url = f"http://{host}:{port or find_port()}"
        self.token = token or find_token()
        self.timeout = timeout
        self._session = requests.Session()

    def _headers(self) -> Dict[str, str]:
        h = {"Content-Type": "application/json"}
        if self.token:
            h["Authorization"] = f"Bearer {self.token}"
        return h

    def call(self, tool: str, params: Optional[dict] = None, timeout: Optional[float] = None) -> dict:
        """Invoke a tool and return the full structured response (``ok``, ``text``, ``data``...)."""
        payload = {"tool": tool, "params": {k: v for k, v in (params or {}).items() if v is not None}}
        try:
            r = self._session.post(f"{self.base_url}/invoke", json=payload, headers=self._headers(),
                                   timeout=timeout or self.timeout)
        except requests.exceptions.ConnectionError:
            raise ConnectionError(
                f"Cannot connect to WebCure API at {self.base_url}. "
                "Start it in VS Code: Command Palette -> 'WebCure: Start API Server'"
            ) from None
        if r.status_code == 401:
            raise WebCureError("Unauthorized: set WEBCURE_TOKEN or make sure .webcure/api-token is readable.",
                               "UNAUTHORIZED")
        try:
            data = r.json()
        except ValueError:
            r.raise_for_status()
            raise WebCureError(f"Unexpected response: {r.text[:200]}")
        ok = data.get("ok", data.get("success"))
        if not ok:
            info = data.get("errorInfo") or {}
            raise WebCureError(info.get("message") or data.get("error") or "unknown error",
                               info.get("code", "INTERNAL"), info.get("hint"), data)
        return data

    def invoke(self, tool: str, params: Optional[dict] = None, timeout: Optional[float] = None) -> str:
        """Invoke a tool and return its text output."""
        data = self.call(tool, params, timeout)
        return data.get("text", data.get("output", ""))

    def data(self, tool: str, params: Optional[dict] = None, timeout: Optional[float] = None) -> Any:
        """Invoke a tool and return its structured ``data`` payload."""
        return self.call(tool, params, timeout).get("data")

    def health(self) -> bool:
        try:
            r = self._session.get(f"{self.base_url}/health", timeout=5)
            r.raise_for_status()
            return r.json().get("status") == "ok"
        except Exception:
            return False

    def tools(self) -> List[str]:
        r = self._session.get(f"{self.base_url}/tools", headers=self._headers(), timeout=10)
        r.raise_for_status()
        return r.json().get("tools", [])
