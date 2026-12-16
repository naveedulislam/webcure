"""
WebCure Python client: convenience functions for recorded scripts.

Usage (auto-generated scripts):
    from webcure import navigate, click, type_text

Usage (class-based):
    from webcure import WebCure
    wc = WebCure()                       # port/token discovered from .webcure/
    wc.invoke("navigate", {"url": "https://example.com"})
    rows = wc.data("extractTable", {"format": "json"})

Targets passed to click/hover/type_text/... may be visible text, a CSS/XPath
selector, or an explicit prefix: ``css=``, ``xpath=``, ``text=``, ``label=``,
``placeholder=``, ``testid=``, ``ref=`` or ``role=button[name=Save]``.
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Union

from webcure.client import WebCure, WebCureError, find_port, find_token

__all__ = [
    "WebCure", "WebCureError", "find_port", "find_token", "set_port", "configure", "invoke",
    "launch_browser", "close_browser", "navigate", "click", "double_click", "right_click",
    "type_text", "press_key", "hover", "scroll_down", "scroll_up", "scroll_right", "scroll_left",
    "refresh", "go_back", "go_forward", "select_option", "switch_window", "screenshot",
    "resize_browser", "fullscreen_browser", "snapshot", "find", "interact", "evaluate", "extract",
    "wait_for", "wait_for_element", "wait_idle", "assert_that", "get", "extract_table",
    "open_menu", "search", "fill_form", "upload_file",
]

_client: Optional[WebCure] = None


def _get_client() -> WebCure:
    global _client
    if _client is None:
        _client = WebCure()
    return _client


def configure(port: Optional[int] = None, host: str = "127.0.0.1", token: Optional[str] = None,
              timeout: float = 120) -> WebCure:
    """Replace the module-level client."""
    global _client
    _client = WebCure(port=port, host=host, token=token, timeout=timeout)
    return _client


def set_port(port: int) -> None:
    """Change the API server port (default: discovered from .webcure/api-port, else 5678)."""
    configure(port=port)


def invoke(tool: str, params: Optional[dict] = None, timeout: Optional[float] = None) -> str:
    return _get_client().invoke(tool, params, timeout)


# ---------------------------------------------------------------------------
# Browser & navigation
# ---------------------------------------------------------------------------

def launch_browser(url: Optional[str] = None, headless: bool = False, browser: str = "chromium"):
    """Open the browser (headless/browser are controlled by the webcure.browser.* settings)."""
    return invoke("launchBrowser", {"url": url})


def close_browser():
    return invoke("close")


def navigate(url: str, wait_until: Optional[str] = None):
    return invoke("navigate", {"url": url, "waitUntil": wait_until})


def refresh():
    return invoke("navigate", {"action": "reload"})


def go_back():
    return invoke("navigateBack")


def go_forward():
    return invoke("navigate", {"action": "forward"})


def switch_window(title: str):
    return invoke("tabs", {"action": "select", "title": title})


def resize_browser(preset_or_width: Union[str, int, None] = None, height: Optional[int] = None):
    if isinstance(preset_or_width, int) and height is not None:
        return invoke("resize", {"width": preset_or_width, "height": height})
    if isinstance(preset_or_width, str):
        return invoke("resize", {"preset": preset_or_width})
    return invoke("resize")


def fullscreen_browser():
    return invoke("resize", {"preset": "fullscreen"})


# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------

def click(target: str, **kwargs):
    return invoke("click", {**_target_args(target), **_extra(kwargs)})


def double_click(target: str, **kwargs):
    return invoke("click", {**_target_args(target), "double": True, **_extra(kwargs)})


def right_click(target: str, **kwargs):
    return invoke("click", {**_target_args(target), "button": "right", **_extra(kwargs)})


def hover(target: str, **kwargs):
    return invoke("hover", {**_target_args(target), **_extra(kwargs)})


def type_text(text: str, into: Optional[str] = None, submit: bool = False, **kwargs):
    args: Dict[str, Any] = {"value": text, **_extra(kwargs)}
    if into:
        args.update(_target_args(into))
    if submit:
        args["submit"] = True
    return invoke("type", args)


def press_key(key: str, target: Optional[str] = None):
    args: Dict[str, Any] = {"key": key}
    if target:
        args.update(_target_args(target))
    return invoke("pressKey", args)


def select_option(combo_box: str, value: Union[str, List[str]], **kwargs):
    values = value if isinstance(value, list) else [value]
    return invoke("selectOption", {**_target_args(combo_box), "values": values, **_extra(kwargs)})


def fill_form(fields: List[Dict[str, Any]]):
    return invoke("fillForm", {"fields": fields})


def upload_file(paths: Union[str, List[str]], target: Optional[str] = None):
    args: Dict[str, Any] = {"paths": paths if isinstance(paths, list) else [paths]}
    if target:
        args.update(_target_args(target))
    return invoke("fileUpload", args)


def _scroll(direction: str, pixels: int):
    return invoke("scroll", {"direction": direction, "amount": pixels})


def scroll_down(pixels: int = 300):
    return _scroll("down", pixels)


def scroll_up(pixels: int = 300):
    return _scroll("up", pixels)


def scroll_right(pixels: int = 300):
    return _scroll("right", pixels)


def scroll_left(pixels: int = 300):
    return _scroll("left", pixels)


def interact(action: str, ref: Optional[str] = None, text: Optional[str] = None,
             selector: Optional[str] = None, value: Optional[str] = None, **kwargs):
    return invoke("interact", {"action": action, "ref": ref, "text": text, "selector": selector,
                               "value": value, **_extra(kwargs)})


def evaluate(expression: str, ref: Optional[str] = None):
    return invoke("evaluate", {"function": expression, "ref": ref})


# ---------------------------------------------------------------------------
# Reading & checking
# ---------------------------------------------------------------------------

def screenshot(path: Optional[str] = None, full_page: bool = False):
    return invoke("screenshot", {"fullPage": full_page, "outputPath": path})


def snapshot(interactive_only: bool = False):
    return invoke("snapshot", {"interactiveOnly": interactive_only or None})


def find(text: Optional[str] = None, selector: Optional[str] = None, **kwargs):
    return invoke("find", {"text": text, "selector": selector, **_extra(kwargs)})


def extract(selector: Optional[str] = None, max_length: Optional[int] = None):
    return invoke("extract", {"selector": selector, "maxLength": max_length})


def get(target: Optional[str] = None, prop: str = "text", attribute: Optional[str] = None, **kwargs):
    """Read a property (text, value, attribute, checked, visible, count, title, url, ...)."""
    args: Dict[str, Any] = {"property": prop, "attribute": attribute, **_extra(kwargs)}
    if target:
        args.update(_target_args(target))
    return _get_client().data("get", args)


def assert_that(kind: str, target: Optional[str] = None, expected: Any = None,
                match: Optional[str] = None, timeout: Optional[int] = None, **kwargs):
    """Assert page state; raises WebCureError(code='ASSERTION_FAILED') on failure."""
    args: Dict[str, Any] = {"kind": kind, "expected": expected, "match": match,
                            "timeout": timeout, **_extra(kwargs)}
    if target:
        args.update(_target_args(target))
    return invoke("assert", args)


def wait_for(text: Optional[str] = None, text_gone: Optional[str] = None,
             time: Optional[float] = None, url: Optional[str] = None):
    return invoke("waitFor", {"text": text, "textGone": text_gone, "time": time, "url": url})


def wait_for_element(target: str, state: str = "visible", timeout: Optional[int] = None):
    return invoke("waitForElement", {**_target_args(target), "state": state, "timeout": timeout})


def wait_idle(timeout: Optional[int] = None):
    return invoke("waitIdle", {"timeout": timeout})


def extract_table(target: Optional[str] = None, fmt: str = "json", output_path: Optional[str] = None,
                  columns: Optional[List[str]] = None, max_rows: Optional[int] = None):
    args: Dict[str, Any] = {"format": fmt, "outputPath": output_path, "columns": columns, "maxRows": max_rows}
    if target:
        args.update(_target_args(target))
    data = _get_client().data("extractTable", args)
    return data if fmt == "json" else invoke("extractTable", args)


# ---------------------------------------------------------------------------
# App-aware helpers (Saviynt and similar)
# ---------------------------------------------------------------------------

def open_menu(path: Union[str, List[str]]):
    """Open a navigation menu path, e.g. ``"Admin > Identity Repository > Users"``."""
    return invoke("openMenu", {"path": path})


def search(query: str, submit: str = "enter"):
    return invoke("search", {"query": query, "submit": submit})


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

_SPATIAL = {"below": "below", "above": "above", "right_of": "toRightOf", "left_of": "toLeftOf",
            "near": "near", "nth": "nth", "exact": "exact", "within": "within", "frame": "frame",
            "timeout": "timeout"}


def _extra(kwargs: dict) -> dict:
    return {_SPATIAL[k]: v for k, v in kwargs.items() if k in _SPATIAL and v is not None}


_SELECTOR_START = re.compile(r"^(//|\./|\(//|#|\.[a-zA-Z_-]|\[)")
_TAG_SELECTOR = re.compile(r"^[a-zA-Z][a-zA-Z0-9-]*([.#\[]|:[a-zA-Z-]+(\(|$|[\s.#\[>:])| *> *)")
_ROLE = re.compile(r"^role=([a-zA-Z]+)(?:\[name=['\"]?(.*?)['\"]?\])?$")


def _is_selector(target: str) -> bool:
    """Same heuristic as the extension's looksLikeSelector()."""
    s = (target or "").strip()
    if not s:
        return False
    if _SELECTOR_START.match(s):
        return True
    return bool(_TAG_SELECTOR.match(s)) and "  " not in s and not s.endswith((".", "!", "?"))


def _target_args(target: str) -> Dict[str, Any]:
    """Build target args from a string; explicit prefixes win over the heuristic."""
    t = target.strip()
    prefix, sep, rest = t.partition("=")
    if sep:
        p = prefix.lower()
        if p in ("css", "xpath"):
            return {"selector": rest if p == "css" else f"xpath={rest}", "element": t}
        if p in ("text", "label", "placeholder", "ref"):
            return {p: rest, "element": t}
        if p in ("testid", "test-id", "data-testid"):
            return {"testId": rest, "element": t}
        if p == "role":
            m = _ROLE.match(t)
            if m:
                out: Dict[str, Any] = {"role": m.group(1), "element": t}
                if m.group(2):
                    out["name"] = m.group(2)
                return out
    if _is_selector(t):
        return {"selector": t, "element": t}
    return {"text": t, "element": t}
