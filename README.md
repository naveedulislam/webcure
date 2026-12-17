# WebCure

Browser automation for AI agents and developers. Drive real web applications — Saviynt and any other browser-based app — from GitHub Copilot chat, from a terminal agent (Copilot CLI, Claude Code, Cursor, Antigravity …), from Python, or from recorded test scripts.

WebCure is a VS Code extension with **three front doors onto one Playwright engine**:

1. **Language Model Tools** — 49 `explorer_*` tools registered with `vscode.lm.registerTool()` and grouped into two tool sets (`#webcure`, `#webcureRead`) so Copilot can control the browser directly in chat.
2. **File Bridge + CLI** — a concurrency-safe file protocol (`.webcure/requests/` → `.webcure/responses/`) wrapped by `node .webcure/cli.js`, so any agent that can run shell commands can drive the same browser.
3. **HTTP API + Python client** — an optional, loopback-only, token-protected HTTP API (`POST /invoke`) and the `webcure` Python package.

All three go through the same tool registry (`src/tools/registry.ts`): `explorer_click` in Copilot, `node .webcure/cli.js click …` in a terminal and `webcure.click(…)` in Python execute exactly the same code and return the same `{ok, text, data, error}` result.

### What's new in 1.1

- **21 new tools** — `explorer_get`, `explorer_assert`, `explorer_extract_table`, `explorer_open_menu`, `explorer_search`, `explorer_wait_idle`, `explorer_wait_for_response`, `explorer_session`, `explorer_storage`, `explorer_emulate`, `explorer_downloads`, `explorer_scroll`, `explorer_mouse`, `explorer_page_info`, `explorer_frames`, `explorer_highlight`, `explorer_pdf`, `explorer_network_request`, `explorer_record`, `explorer_trace`, `explorer_batch`.
- **One targeting model everywhere** — `ref`, `role`+`name`, `label`, `text`, `placeholder`, `testId` or `selector`, plus `exact`, `nth`, `frame`, `within` and positional modifiers (`near`, `above`, `below`, `toLeftOf`, `toRightOf`). Iframes are supported through `frame=`.
- **Structured, actionable errors** — `NOT_FOUND`, `AMBIGUOUS`, `NOT_VISIBLE`, `DISABLED`, `TIMEOUT`, `ASSERTION_FAILED`, … each with a hint. Missing elements fail fast instead of waiting 30 s.
- **Saviynt site profile** — menu navigation (`Admin > Identity Repository > Users`), grid extraction, search boxes and spinner/XHR-aware idle waits tuned for Saviynt; generic fallbacks for other apps.
- **Bridge protocol v2** — per-request files, atomic writes, a heartbeat, parallel-safe clients, a new CLI with exit codes, `--text`, `--input` and `status`.
- **Secure HTTP API** — loopback only, per-install token, browser origins rejected.
- **Login sessions** — save/restore cookies + storage (`explorer_session`), optional persistent browser profile.
- **Recorder hardening** — secrets are never written to recordings or scripts, Python generation is escaping-safe, `assert not visible` really fails, and generated scripts honour `HEADLESS` / `BROWSER_CHANNEL`.
- **Trace → script** — record the agent's tool calls and export them as Markdown, JSON or a replayable Python script.
- **Settings** for browser channel, headless mode, viewport, persistent profile, downloads, timeouts, evaluate policy and output limits.

See [CHANGELOG.md](CHANGELOG.md) for the full list and [docs/agent-instructions.md](docs/agent-instructions.md) for a ready-to-paste agent prompt.

---

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Prerequisites](#prerequisites)
- [Installation (Step by Step)](#installation-step-by-step)
- [Quick Start: VS Code Copilot (Language Model Tools)](#quick-start-vs-code-copilot-language-model-tools)
- [Quick Start: Terminal Agents (File Bridge + CLI)](#quick-start-terminal-agents-file-bridge--cli)
- [Targeting Elements](#targeting-elements)
- [Results and Errors](#results-and-errors)
- [Language Model Tools Reference](#language-model-tools-reference)
- [Working with Saviynt](#working-with-saviynt)
- [Login Sessions](#login-sessions)
- [Tracing and Batching](#tracing-and-batching)
- [CLI and File Bridge Reference](#cli-and-file-bridge-reference)
- [VS Code Commands (Command Palette)](#vs-code-commands-command-palette)
- [HTTP API Server](#http-api-server)
- [Browser Session Recording](#browser-session-recording)
  - [Assertions](#assertions)
- [API Script Recording & Python Playback (Legacy)](#api-script-recording--python-playback-legacy)
- [JSON Script Runner](#json-script-runner)
- [Configuration](#configuration)
- [Development](#development)
- [Testing](#testing)
- [Troubleshooting](#troubleshooting)

---

## Architecture Overview

```
┌──────────────────────────────────────────────────────────────────────────┐
│                             WebCure Extension                            │
│                                                                          │
│  ┌───────────────────┐  ┌─────────────────────┐  ┌────────────────────┐  │
│  │ LM Tools          │  │ File Bridge v2      │  │ HTTP API           │  │
│  │ 49 explorer_*     │  │ .webcure/requests/  │  │ 127.0.0.1:5678     │  │
│  │ tool sets:        │  │ .webcure/responses/ │  │ Bearer token       │  │
│  │ #webcure          │  │ bridge.json (beat)  │  │ .webcure/api-token │  │
│  │ #webcureRead      │  │ cli.js              │  │ Python client      │  │
│  └─────────┬─────────┘  └──────────┬──────────┘  └─────────┬──────────┘  │
│            └───────────────────────┼───────────────────────┘             │
│                                    ▼                                     │
│   ┌──────────────────────────────────────────────────────────────────┐   │
│   │ Tool registry (src/tools/registry.ts)                            │   │
│   │  command map + legacy aliases → TOOL_SPECS → {ok,text,data,error}│   │
│   │  trace hook · error codes · output limits                        │   │
│   └───────────────────────────────┬──────────────────────────────────┘   │
│                                   ▼                                      │
│   ┌──────────────────────────────────────────────────────────────────┐   │
│   │ Targeting (core/targeting.ts) · Snapshot refs (core/snapshot.ts) │   │
│   │ Site profiles (profiles/: saviynt, generic)                      │   │
│   └───────────────────────────────┬──────────────────────────────────┘   │
│                                   ▼                                      │
│   ┌──────────────────────────────────────────────────────────────────┐   │
│   │ BrowserManager (playwright-core): Chrome/Edge/Chromium, popups,  │   │
│   │ dialogs, console/network buffers, downloads, persistent profile  │   │
│   └──────────────────────────────────────────────────────────────────┘   │
│                                                                          │
│   Step Recorder (Markdown / Playwright Python / Helium)                  │
│   API Script Recorder (legacy) · JSON Script Runner                      │
└──────────────────────────────────────────────────────────────────────────┘
```

**Key points:**

- `src/bridge/tool-schemas.ts` is the single source of truth for tool names, descriptions and input schemas. `package.json` is generated from it (`npm run sync:tools`), and a test fails if the two drift.
- `src/bridge/command-map.ts` maps every LM tool to a short bridge name (`explorer_click` → `click`) and keeps all the old bridge names (`typeText`, `scrollDown`, `getPageText`, `selectTab`, …) working by translating them into the new tools.
- Read-only tools (snapshot, find, get, extract, tables, screenshots, waits, diagnostics) run without a confirmation prompt; state-changing tools show a confirmation describing the target.

---

## Prerequisites

- **Node.js 22+** for building and packaging. Check with `node --version`; the repo's `.nvmrc` pins 22, so `nvm use` picks it up. Older Node fails at `npm run package` with `ERR_REQUIRE_ESM`, because the patched `css-what` used by `vsce` is ESM-only.
- **npm** — comes with Node.js
- **Google Chrome or Microsoft Edge** — WebCure uses `playwright-core` with your system browser by default. To use Playwright's bundled Chromium instead, run `npx playwright install chromium` and set `webcure.browser.channel` to `chromium`.
- **VS Code 1.101+** with GitHub Copilot — for Language Model Tools and tool sets
- **Python 3.9+** (optional) — for the Python client and generated test scripts (`pip install playwright` or `pip install helium`)

---

## Installation (Step by Step)

### Step 1: Get the source code

```bash
cd ~/Developer
git clone https://github.com/naveedulislam/webcure.git webcure
```

Or if you already have the source:

```bash
cd ~/Developer/webcure
```

### Step 2: Install dependencies

```bash
npm install
```

### Step 3: Compile the TypeScript

```bash
npm run compile
```

This runs `tsc` and outputs JavaScript to the `out/` directory.

### Step 4: Package into a .vsix file

```bash
npm run package
```

This produces `webcure-<version>.vsix` (e.g. `webcure-1.1.0.vsix`) in the project root. The version comes from `package.json`.

### Step 5: Install in your editor

**VS Code (command line):**

```bash
code --install-extension webcure-1.1.0.vsix
```

**VS Code (graphical):**

1. Open VS Code
2. Press `Cmd+Shift+P` (macOS) or `Ctrl+Shift+P` (Windows/Linux)
3. Type **Extensions: Install from VSIX...**
4. Navigate to `~/Developer/webcure/`
5. Select `webcure-1.1.0.vsix`
6. Restart VS Code when prompted

**Cursor (command line):**

```bash
cursor --install-extension webcure-1.1.0.vsix
```

**Cursor (graphical):**

1. Open Cursor
2. Press `Cmd+Shift+P`
3. Type **Extensions: Install from VSIX...**
4. Select `webcure-1.1.0.vsix`
5. Restart Cursor

### Step 6: Verify the installation

1. Open the Command Palette: `Cmd+Shift+P`
2. Type **WebCure**
3. You should see the WebCure commands (Navigate to URL, Record Browser Session, Copy API Token, …)
4. In a terminal at the workspace root: `node .webcure/cli.js status` should print the bridge status

---

## Quick Start: VS Code Copilot (Language Model Tools)

Once the extension is installed, the 49 `explorer_*` tools are registered automatically (`onStartupFinished`). Copilot picks them up in Agent mode.

**Example conversation:**

> **You:** Open https://example.com, take a snapshot and click "More information"  
> **Copilot:** _(uses `explorer_navigate`, `explorer_snapshot`, `explorer_click ref=e5`)_

> **You:** In Saviynt, go to Admin > Identity Repository > Users, search for "jdoe" and give me the result grid as a table  
> **Copilot:** _(uses `explorer_open_menu`, `explorer_search`, `explorer_extract_table`)_

Reference a single tool with `#`, or a whole tool set:

```
#explorer_navigate to https://news.ycombinator.com
#webcureRead what does the current page show?
#webcure log in with the saved "saviynt-dev" session and open the Users page
```

| Tool set       | Contents                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| `#webcure`     | All 49 tools                                                                                               |
| `#webcureRead` | Read-only inspection: snapshot, find, get, extract, extract_table, page_info, frames, screenshot, console/network messages, scrape_menu, scrape_page, assert, wait_for, wait_idle |

Tools that change state (clicks, typing, navigation, evaluate, storage, sessions, …) show a confirmation describing what they will do (e.g. *Click button "Save"*), which you can allow once or always. Read-only tools run without prompting.

---

## Quick Start: Terminal Agents (File Bridge + CLI)

When the extension activates it creates the bridge folder (default `<workspace>/.webcure/`, configurable with `webcure.bridge.folder`):

| Path                   | Purpose                                                                 |
| ---------------------- | ----------------------------------------------------------------------- |
| `cli.js`               | The CLI (kept in sync with `src/bridge/cli-template.js`)                |
| `requests/`            | One `<id>.json` per request written by clients                          |
| `responses/`           | One `<id>.json` per result written by the extension                     |
| `bridge.json`          | Heartbeat: protocol version, pid, workspace, last beat                  |
| `api-token`, `api-port`| HTTP API token (mode 0600) and the port actually bound                  |
| `sessions/`            | Saved login sessions (`explorer_session`)                               |
| `traces/`              | Exported tool-call traces (`explorer_trace`)                            |
| `artifacts/`           | Default location for screenshots, PDFs and tables                       |

### How It Works (protocol v2)

1. The agent runs `node .webcure/cli.js click role=button name=Save`.
2. `cli.js` checks the heartbeat in `bridge.json` (exits with code 3 within ~3 s if VS Code isn't running), then atomically writes `requests/<id>.json`.
3. The extension runs requests one at a time in arrival order and writes `responses/<id>.json` atomically.
4. `cli.js` reads and deletes its own response, prints it and sets the exit code.

Several agents or terminals can call the CLI at the same time — each request has its own file. The old single-slot `input.json` → `output.json` protocol is still accepted for existing scripts.

### CLI Examples

```bash
# State without launching anything
node .webcure/cli.js status
node .webcure/cli.js pageInfo

# Navigate and look at the page
node .webcure/cli.js navigate url=https://example.com
node .webcure/cli.js snapshot interactiveOnly=true --text

# Act with refs from the snapshot, or with semantic targets
node .webcure/cli.js click ref=e12
node .webcure/cli.js click role=button name="Sign in"
node .webcure/cli.js type label=Username value=admin
node .webcure/cli.js type label=Password value="$PASSWORD" submit=true
node .webcure/cli.js click text=Edit below="Profile"

# Read values and verify
node .webcure/cli.js get testId=status property=text
node .webcure/cli.js assert kind=text testId=status expected="Welcome"
node .webcure/cli.js extractTable format=csv outputPath=users.csv

# Nested input as JSON
node .webcure/cli.js fillForm --input='{"fields":[{"label":"Email","value":"a@b.c"},{"label":"Remember me","value":true}]}'
node .webcure/cli.js batch --input='{"steps":[{"tool":"navigate","args":{"url":"https://example.com"}},{"tool":"snapshot"}]}'

# Help and tool list
node .webcure/cli.js help
node .webcure/cli.js tools --text
```

**Exit codes:** `0` success · `1` the tool reported an error (`ok:false`) · `2` usage error / timeout · `3` WebCure is not running (no heartbeat).

---

## Targeting Elements

Every element tool (click, hover, type, select, get, assert, extract_table, …) accepts the same target fields. Use the first one that fits:

| Field                      | Example                                   | Notes                                                         |
| -------------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| `ref`                      | `ref=e12`                                 | From `explorer_snapshot` / `explorer_find`. Most reliable.    |
| `role` + `name`            | `role=button name="Save"`                 | ARIA role and accessible name                                 |
| `label`                    | `label="First Name"`                      | Form fields by label (also `aria-label`)                      |
| `text`                     | `text="Import/Export"`                    | Visible text                                                  |
| `placeholder`              | `placeholder="Search"`                    |                                                               |
| `testId`                   | `testId=status`                           | `data-testid`                                                 |
| `selector`                 | `selector="#user"` / `selector="//td[2]"` | CSS or XPath                                                  |

Modifiers: `exact=true` (exact text match), `nth=<n>` (0-based when several match), `frame=<name|url|css>` (inside an iframe — see `explorer_frames`), `within=<css>` (inside a container such as a dialog), and positional `near`, `above`, `below`, `toLeftOf`, `toRightOf` (`click text=Edit toRightOf="jdoe"`).

If a target matches several elements the tool fails with `AMBIGUOUS` (listing the matches) instead of clicking the wrong one — add `nth`, `exact=true` or a more specific target, or use a `ref`. The legacy `element` field (a human-readable description) is still accepted and is used in confirmation messages.

---

## Results and Errors

Every surface returns the same result shape:

```json
{ "ok": false, "text": "No element matches label \"Usrname\".", "error": { "code": "NOT_FOUND", "message": "…", "hint": "Take explorer_snapshot and use a ref, or try text=/role=." }, "data": null, "durationMs": 412 }
```

| Code               | Meaning                                                             |
| ------------------ | ------------------------------------------------------------------- |
| `NOT_FOUND`        | Nothing matches the target                                          |
| `AMBIGUOUS`        | Several elements match — candidates are listed                      |
| `NOT_VISIBLE`      | Element exists but is hidden                                        |
| `DISABLED`         | Element is disabled                                                 |
| `TIMEOUT`          | Wait or action timed out                                            |
| `ASSERTION_FAILED` | `explorer_assert` failed — the actual value is included             |
| `INVALID_ARGS`     | Missing/invalid input                                               |
| `NO_BROWSER`       | Tool needs an open page                                             |
| `UNKNOWN_COMMAND`  | Unknown tool/bridge name                                            |
| `CANCELLED`        | Cancelled by the user                                               |
| `INTERNAL`         | Anything else                                                       |

Long outputs (snapshots, scrapes) are truncated at `webcure.maxOutputChars` with a hint on how to narrow them.

---

## Language Model Tools Reference

The **Bridge** column is the short name used by the CLI, the API and the Python client. **RO** marks read-only tools.

### Browser & navigation

| Tool                     | Bridge          | Description                                                                 |
| ------------------------ | --------------- | --------------------------------------------------------------------------- |
| `explorer_navigate`      | `navigate`      | Open a URL (optionally in a new tab), or `action=back/forward/reload`       |
| `explorer_navigate_back` | `navigateBack`  | Go back                                                                     |
| `explorer_tabs`          | `tabs`          | List / new / select / close tabs; popups opened by the app show up here     |
| `explorer_resize`        | `resize`        | Width/height or preset `desktop` (1440×900), `tablet` (820×1180), `mobile` (390×844), `fullscreen` |
| `explorer_close`         | `close`         | Close the browser                                                           |
| `explorer_install`       | `install`       | Check the configured browser and how to install it                          |

### Acting on the page

| Tool                      | Bridge          | Description                                                                           |
| ------------------------- | --------------- | ------------------------------------------------------------------------------------- |
| `explorer_click`          | `click`         | Click (`double`, `button=right`, `modifiers`)                                         |
| `explorer_hover`          | `hover`         | Hover                                                                                 |
| `explorer_type`           | `type`          | Type into a field (`submit`, `slowly`, `append`)                                      |
| `explorer_type_from_file` | `typeFromFile`  | Type the contents of a file                                                           |
| `explorer_press_key`      | `pressKey`      | Key or chord (`Enter`, `Control+A`), optionally on a target                           |
| `explorer_select_option`  | `select`        | Native `<select>` and custom comboboxes (MUI / Saviynt dropdowns)                     |
| `explorer_fill_form`      | `fillForm`      | Fill many fields; field type is inferred (textbox, checkbox, radio, combobox, slider) |
| `explorer_drag`           | `drag`          | Drag source onto target                                                               |
| `explorer_file_upload`    | `fileUpload`    | Upload files via a file input or a styled "Browse" button                             |
| `explorer_handle_dialog`  | `handleDialog`  | Pre-arm the answer for the next alert/confirm/prompt and show the last dialog         |
| `explorer_interact`       | `interact`      | Generic action (click, type, hover, clear, select, check, uncheck, press, focus)      |
| `explorer_scroll`         | `scroll`        | Scroll page or container, `to=top/bottom`, or scroll an element into view             |
| `explorer_mouse`          | `mouse`         | Low-level mouse at x/y (canvas, maps)                                                 |

### Reading the page

| Tool                       | Bridge          | RO | Description                                                                        |
| -------------------------- | --------------- | -- | ---------------------------------------------------------------------------------- |
| `explorer_snapshot`        | `snapshot`      | ✓  | Accessibility tree with `[ref=eN]`; `interactiveOnly`, `within=<text>`, `maxDepth` |
| `explorer_find`            | `find`          | ✓  | Find matching elements and get refs                                                |
| `explorer_get`             | `get`           | ✓  | text, value, attribute, visible, enabled, checked, count, bbox, html …             |
| `explorer_extract`         | `extract`       | ✓  | Visible text of the page or an element (`maxLength`, default 8000)                 |
| `explorer_extract_table`   | `extractTable`  | ✓  | HTML table / ARIA grid / MUI DataGrid → Markdown, CSV or JSON; `outputPath`        |
| `explorer_take_screenshot` | `screenshot`    | ✓  | Viewport, full page or element                                                     |
| `explorer_page_info`       | `pageInfo`      | ✓  | URL, title, tabs, frames, dialogs, errors, downloads, recording state — never launches a browser |
| `explorer_frames`          | `frames`        | ✓  | List iframes for use with `frame=`                                                 |
| `explorer_highlight`       | `highlight`     | ✓  | Outline an element (for humans watching)                                           |
| `explorer_pdf`             | `pdf`           | ✓  | Save as PDF (headless Chromium only)                                               |
| `explorer_scrape_menu`     | `scrapeMenu`    | ✓  | Navigation menu tree as JSON                                                       |
| `explorer_scrape_page`     | `scrapePage`    | ✓  | Forms, tables and filters as JSON                                                  |

### Waiting & verifying

| Tool                         | Bridge            | Description                                                                         |
| ---------------------------- | ----------------- | ----------------------------------------------------------------------------------- |
| `explorer_wait_for`          | `waitFor`         | Text appears/disappears, URL (substring or `*` glob), load state, or `time` (≤300 s) |
| `explorer_wait_for_element`  | `waitForElement`  | Element visible / hidden / attached / detached                                      |
| `explorer_wait_idle`         | `waitIdle`        | Spinners gone and XHR/fetch quiet (profile-aware)                                   |
| `explorer_wait_for_response` | `waitForResponse` | Wait for a response whose URL matches (substring, glob or `/regex/`)                |
| `explorer_assert`            | `assert`          | visible, hidden, text, value, checked, unchecked, enabled, disabled, count, attribute, title, url, pageContains (`match=contains/exact/regex`) |

### Diagnostics & state

| Tool                        | Bridge            | RO | Description                                                         |
| --------------------------- | ----------------- | -- | ------------------------------------------------------------------- |
| `explorer_console_messages` | `consoleMessages` | ✓  | Console output (`onlyErrors`, `limit`)                              |
| `explorer_network_requests` | `networkRequests` | ✓  | Recent requests with ids (`filter`, `onlyFailed`, `limit`)          |
| `explorer_network_request`  | `networkRequest`  | ✓  | Headers and body of one request                                     |
| `explorer_downloads`        | `downloads`       | ✓  | List downloads, wait for one, or get the last                       |
| `explorer_evaluate`         | `evaluate`        |    | Run JavaScript (can be disabled with `webcure.allowEvaluate`)       |
| `explorer_session`          | `session`         |    | Save / load / list / delete login sessions                          |
| `explorer_storage`          | `storage`         |    | Get/set/clear cookies, localStorage, sessionStorage                 |
| `explorer_emulate`          | `emulate`         |    | Color scheme, print media, reduced motion, offline, geolocation, extra headers (`'reset'` to clear) |

### App-aware (Saviynt and similar)

| Tool                 | Bridge     | Description                                                                  |
| -------------------- | ---------- | ---------------------------------------------------------------------------- |
| `explorer_open_menu` | `openMenu` | Walk a menu path: `"Admin > Identity Repository > Users"` (also `›`, `»`, or `" / "`) |
| `explorer_search`    | `search`   | Fill the page's search box, submit (`enter`/`button`/`none`) and wait idle   |

### Recording & automation

| Tool             | Bridge   | Description                                                                       |
| ---------------- | -------- | --------------------------------------------------------------------------------- |
| `explorer_record`| `record` | Start/stop/status of the step recorder (`markdown`, `python`, `both`, `helium`)   |
| `explorer_trace` | `trace`  | Record WebCure tool calls; export as Markdown, JSON or replayable Python          |
| `explorer_batch` | `batch`  | Run several tool calls in one request (`continueOnError` per step)                |

---

## Working with Saviynt

The `webcure.profile` setting (`auto` by default) selects a site profile. In `auto` mode the **Saviynt** profile is used for URLs matching `saviyntcloud.com`, `saviynt.com` or `/ECM/`; everything else uses the **generic** profile. A profile tells the app-aware tools where menus, grids, search boxes and loading indicators are:

- `explorer_open_menu` — clicks each level of a menu path, waiting for the app to settle between levels.
- `explorer_search` — finds the grid's search box (`.dataTables_filter input`, MUI search, `placeholder*=Search`, …), types the query, submits and waits for the grid to refresh.
- `explorer_wait_idle` — waits until MUI progress bars, `.blockUI`, `#loading`, DataTables "processing" overlays and pending XHR/fetch are gone.
- `explorer_extract_table` — prefers MUI DataGrid / DataTables and returns rows with real column headers.

Typical flow:

```bash
node .webcure/cli.js session action=load name=saviynt-dev        # restore SSO cookies
node .webcure/cli.js openMenu path="Admin > Identity Repository > Users"
node .webcure/cli.js search query=jdoe
node .webcure/cli.js extractTable format=markdown --text
```

## Login Sessions

`explorer_session action=save name=<name>` stores the browser's cookies and localStorage (Playwright storage state) in `.webcure/sessions/<name>.json` (mode 0600). `action=load` relaunches the browser context with that state and reopens `url` (or the page you were on); `list` and `delete` manage saved sessions. Session files contain credentials — don't commit them.

Alternatively set `webcure.browser.userDataDir` (e.g. `~/.webcure/profile`) to keep a persistent browser profile so SSO survives restarts.

## Tracing and Batching

- **Trace:** `trace action=start`, do the work, then `trace action=export format=python` writes `.webcure/traces/trace-<time>.py` — a Playwright script reproducing the tool calls. Passwords and other secrets are redacted (`********`) in every trace format.
- **Batch:** `explorer_batch` runs many steps in one call (less round-tripping for agents). It stops at the first failure unless the step sets `continueOnError`; the result's `data.results` has per-step outcomes and `ok` is false if any required step failed.

---

## CLI and File Bridge Reference

```
node .webcure/cli.js <command> [key=value ...] [--input='<json>'] [--text] [--timeout=<ms>]
```

- `key=value` values are parsed: `true`/`false`/`null`, numbers and JSON (`[...]`, `{...}`). Text-like keys (`text`, `value`, `name`, `label`, `url`, `selector`, `expected`, …) always stay strings.
- `--input` merges a JSON object into the arguments (for nested structures).
- `--text` prints only the text result; otherwise the full JSON result is printed.
- `--timeout` defaults to `max(60000, timeout + 15000)` ms; `batch`, `run` and `runScript` default to 10 minutes.
- `status` reports whether the bridge is listening; `tools` lists every command with its LM tool name.

Each LM tool has a bridge name (see the tables above). All **legacy bridge commands keep working** and are translated into the new tools:

| Legacy command                                          | Now handled by                                   |
| ------------------------------------------------------- | ------------------------------------------------ |
| `typeText text=… into=…`                                | `type label/text=… value=…`                      |
| `selectOption comboBox=… value=…`                       | `select … values=[…]`                            |
| `scrollDown/Up/Left/Right pixels=…`                     | `scroll direction=… amount=…`                    |
| `doubleClick`, `rightClick`                             | `click double=true` / `click button=right`       |
| `refresh`, `reload`, `goForward`                        | `navigate action=reload/forward`                 |
| `goBack`                                                | `navigateBack`                                   |
| `closeBrowser`                                          | `close`                                          |
| `listTabs`, `newTab`, `closeTab`, `selectTab`, `switchWindow` | `tabs action=…`                            |
| `getPageInfo`, `getAccessibilityTree`                   | `pageInfo`, `snapshot`                           |
| `waitForText`, `wait`                                   | `waitFor`                                        |
| `resizeBrowser`, `fullscreenBrowser`                    | `resize`                                         |
| `uploadFile`, `setDialogAction`                         | `fileUpload`, `handleDialog`                     |
| `scrollToTop`, `scrollToBottom`                         | `scroll to=top/bottom`                           |
| `startStepRecorder`, `stopStepRecorder`                 | `record action=start/stop`                       |

Bridge-only commands: `launchBrowser [url=…]`, `getPageText` / `getPageContent` (raw text/HTML, `maxLength` default 50000), `getDialogText`, `startRecording` / `stopRecording` (legacy API script recorder), `runScript file=…` (JSON script runner), `restartExtensionHost`, `ping`, `status`, `tools` (`listTools`), `help`.

---

## VS Code Commands (Command Palette)

All commands are under the **WebCure** category (`Cmd+Shift+P` / `Ctrl+Shift+P`):

| Command                                     | What it does                                                    |
| ------------------------------------------- | --------------------------------------------------------------- |
| Navigate to URL, Click Element, Type Text … | Test harnesses for each core tool: prompt for input, show the result in the **WebCure Tools** output |
| Open Menu, Extract Table, Assert, Session (save/load) | Test harnesses for the new app-aware tools            |
| Tools Menu                                  | Quick-pick of all test harnesses                                |
| Start API Server / Stop API Server          | Control the HTTP API                                            |
| Copy API Token                              | Copy the API token to the clipboard                             |
| Record API Script (Legacy) / Stop API Script Recording | Legacy recorder                                       |
| Record Browser Session / Stop Browser Session | Step recorder                                                 |
| Insert Wait Step                            | Insert a timed pause while recording                            |
| Assert: Element (`Cmd+Shift+A`)             | Pick an assertion type, then click the element                  |
| Assert: Page Title / Page URL / Element Count / Full Page Snapshot | Page-level assertions while recording    |
| Run Script                                  | Execute a JSON automation script                                |

Stop, Insert Wait Step and the Assert commands are only shown (and `Cmd+Shift+A` only active) while the step recorder is running (`webcure.stepRecording` context key); `webcure.recording` is true while either recorder runs.

---

## HTTP API Server

Enable with `webcure.api.enabled: true` or run **WebCure: Start API Server**.

**Security model:**

- Binds to loopback only (`127.0.0.1` / `::1`); other hosts in `webcure.api.host` are refused. The `Host` header must be a loopback name (DNS-rebinding protection).
- Requests carrying an `Origin` header are rejected, so web pages can't call it.
- Every endpoint except `/health` needs the token from `.webcure/api-token` (random 256-bit token created on first use with mode 0600; delete the file to rotate it). Send it as `Authorization: Bearer <token>` or `X-WebCure-Token: <token>`. **WebCure: Copy API Token** copies it.
- If the port is busy the next free port is used; the bound port is written to `.webcure/api-port`.

```bash
TOKEN=$(cat .webcure/api-token); PORT=$(cat .webcure/api-port)

curl -s http://127.0.0.1:$PORT/health                       # no token needed
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:$PORT/tools
curl -s -X POST http://127.0.0.1:$PORT/invoke \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"tool": "navigate", "params": {"url": "https://example.com"}}'
```

The body accepts `tool` or `command`, and `params` or `args`. The response is the standard result plus the legacy fields `success` and `output`. Unknown tools and invalid arguments return HTTP 400, missing/wrong tokens 401, disallowed hosts/origins 403.

---

## Browser Session Recording

WebCure can record every user interaction in the browser and produce human-readable documentation and/or an automated Python test script. Choose from four output modes when you start a recording.

### Recording Modes

Command Palette → **WebCure: Record Browser Session** presents a mode picker:

| Mode                       | What is produced                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Markdown + Screenshots** | A timestamped folder containing `Recording.md` plus a screenshot for each step. Great for test documentation, bug reports, and onboarding guides. |
| **Python Test Script**     | A standalone Playwright Python script with self-healing locators. No screenshots folder is created.                                               |
| **Both**                   | Markdown with screenshots **and** a Playwright Python script, saved together in the same session folder.                                          |
| **Python + Helium Test Script** | A standalone [Helium](https://github.com/mherrmann/helium) (Selenium) Python script that drives the browser the way a human does — matching elements by their **visible label/text** (`Button("Login")`, `TextField("Username")`), with self-healing locators as an automatic fallback. No screenshots folder is created. |

### How It Works

1. **Start recording:** Command Palette → **WebCure: Record Browser Session**
2. **Choose output mode** (Markdown / Python / Both / Python + Helium)
3. _(Markdown/Both)_ Optionally enter a folder name (blank = auto-timestamp)
4. _(Python/Both/Helium)_ Optionally enter a script filename (default `test_recording.py`)
5. _(Python/Both/Helium)_ Optionally enter a **default wait between steps** in seconds (e.g. `1`). If set, `time.sleep(N)` is added after each action in the generated script.
6. Optionally enter an initial URL (defaults to `https://demo.testfire.net`)
7. **Interact normally** — every click, form input, file upload, and Enter key press is captured
8. **Stop recording:** Command Palette → **WebCure: Stop Browser Session**, or simply close the browser window

### What Gets Captured

| User Action              | Recorded As                                            | Screenshot                                |
| ------------------------ | ------------------------------------------------------ | ----------------------------------------- |
| Click a link or button   | `Clicked on button 'Login'`                            | Taken after the page reacts to the click  |
| Click a dropdown trigger | `Clicked on button 'Options'`                          | Captured via deferred `pointerdown`       |
| Click a menu item        | `Selected 'Edit' from 'Options' dropdown`              | ARIA-aware with trigger label lookup      |
| Select a dropdown option | `Selected menu item 'Orange'`                          | Deferred pointerdown for Radix Select     |
| Change a `<select>`      | `Selected 'Active' from 'Status'`                      | Taken after change                        |
| Type into a field        | `Typed 'admin' into 'Username'`                        | Taken immediately (shows the typed value) |
| Type a password          | `Typed '********' into 'Password'`                     | Value is masked (see [Secrets](#secrets-in-recordings)) |
| Press Enter              | `Pressed 'Enter' on 'Search'`                          | Taken after the page reacts               |
| Upload a file            | `Uploaded file to 'Resume'` (path captured via dialog) | Taken after file selected                 |
| Navigate to URL          | `Performed 'navigate' on 'Navigated to https://...'`   | Taken after page load                     |
| Close the browser        | `Performed 'close' on 'Browser window closed'`         | No screenshot (browser is gone)           |
| Insert Wait Step         | `Wait 2 seconds`                                       | No screenshot (no UI change)              |

### Output Structure

**Markdown + Screenshots** and **Both** modes create a timestamped folder:

```
WebCure_Steps_2026-03-09_22-13-00/
├── Recording.md          # Markdown log with all steps
├── test_recording.py     # Python script (Both mode only)
├── step_1.png
├── step_2.png
└── ...
```

**Python only** mode writes a single timestamped script directly to the workspace root:

```
test_recording_2026-03-09_22-13-00.py
```

**Python + Helium** mode likewise writes a single timestamped script to the workspace root (no screenshots folder):

```
test_recording_2026-03-09_22-13-00.py
```

The Markdown file contains structured entries like:

```markdown
### Step 3

**Action:** Typed 'admin' into 'Username'

![Screenshot for Step 3](./step_3.png)
```

The Python script uses self-healing locators that try multiple strategies in confidence order (test ID → ID → ARIA role → link text → visible text → name → CSS → XPath):

```python
# Step 3: Typed 'admin' into 'Username'
self_healing_fill(page, [
    {"strategy": "id", "value": "uid", "confidence": 0.95},
    {"strategy": "ariaLabel", "value": "Username", "confidence": 0.85},
    {"strategy": "css", "value": "input[name='uid']", "confidence": 0.6},
], "admin")
```

### Python + Helium Test Scripts (Visible-UI First)

Selecting **$(beaker) Python + Helium Test Script** from the recording mode picker generates a [Helium](https://github.com/mherrmann/helium) script instead of a Playwright one. [Helium](https://github.com/mherrmann/helium) is a high-level wrapper around Selenium that lets you drive a page the way a human would — by referring to elements via the **labels and text the user actually sees**.

WebCure leans into that philosophy: wherever a reliable visible label was captured during recording, the generated script prefers Helium's GUI API (`Button`, `Link`, `TextField`, `ComboBox`, `CheckBox`, `RadioButton`, `Text`) over raw locators. The recorded self-healing locators are still emitted, but only as an **automatic fallback** if the visible element cannot be found:

```python
# Step 2: Typed 'alice' into 'Username'
gui_write("alice", TextField("Username"), [
    {"strategy": "css", "value": "#user", "confidence": 0.9},
])

# Step 4: Selected 'English' from 'Language'
gui_select("Language", "English", [
    {"strategy": "css", "value": "#lang", "confidence": 0.8},
])

# Step 6: Clicked on button 'Sign in'
gui_click(Button("Sign in"), [
    {"strategy": "css", "value": "#submit", "confidence": 0.95},
])
```

Each `gui_*` helper first waits for the visible element (`Button(...)`, `TextField(...)`, …) and acts on it; if that element never appears, it transparently falls back to the same confidence-ordered self-healing locators used by the Playwright generator. Elements without a clean visible label (e.g. icon-only or very long text) fall back to a locator-only call automatically.

**Prerequisites:**

```bash
pip install helium
```

`helium` pulls in Selenium and manages the matching ChromeDriver for you. You also need Google Chrome installed.

**Run the generated script:**

```bash
python3 test_recording.py
```

The script launches Chrome (visible by default; set `HEADLESS=1` for headless), replays each step, prints ✅/❌ per-step results to the terminal, writes a `test_results_*.log` file, and exits with code `1` if any step failed — the same pass/fail logging and assertion support as the Playwright output.

### Assertions

During a recording session, you can insert **assertions** to verify the state of the page or specific elements. Assertions are recorded as steps and generate corresponding Python assertion calls in the output script.

#### Quick Start

1. **Start a recording** — Command Palette → **WebCure: Record Browser Session** (Python or Both mode)
2. **Interact normally** — click, type, navigate
3. **Insert an assertion** — press `Cmd+Shift+A` (macOS) / `Ctrl+Shift+A`, pick the assertion type, then click the target element
4. **Stop recording** — the generated Python script includes assertion calls with pass/fail logging

#### Element Assertions

Press `Cmd+Shift+A` or Command Palette → **Assert: Element** to see a QuickPick menu:

| Assertion       | What It Verifies                     | Example Use Case                                                 |
| --------------- | ------------------------------------ | ---------------------------------------------------------------- |
| **Visible**     | Element is visible on the page       | Verify a success message appeared after form submission          |
| **Not Visible** | Element is NOT visible               | Verify an error banner disappeared after correction              |
| **Text**        | Element contains specific text       | Verify a heading shows "Welcome, Admin" after login              |
| **Value**       | Input/select has a specific value    | Verify a form field retained its value after page reload         |
| **Checked**     | Checkbox/radio is checked            | Verify "Remember me" checkbox is checked by default              |
| **Not Checked** | Checkbox/radio is NOT checked        | Verify a terms checkbox starts unchecked                         |
| **Enabled**     | Element is enabled (clickable)       | Verify the submit button is active after filling required fields |
| **Disabled**    | Element is disabled                  | Verify the submit button is greyed out before filling the form   |
| **Attribute**   | Element attribute has expected value | Verify a link's `href` attribute points to the correct URL       |

After picking the type, click the target element on the page. WebCure captures the element's locators and current state, then records the assertion step.

#### Page-Level Assertions

These don't require clicking an element:

| Command                        | What It Verifies                 | Example Use Case                                         |
| ------------------------------ | -------------------------------- | -------------------------------------------------------- |
| **Assert: Page Title**         | `document.title` matches exactly | Verify the page title changes to "Dashboard" after login |
| **Assert: Page URL**           | URL matches (exact or contains)  | Verify redirect to `/dashboard` after successful login   |
| **Assert: Element Count**      | Number of matching elements      | Verify exactly 5 search results are displayed            |
| **Assert: Full Page Snapshot** | Page body contains specific text | Verify "Sign Off" link appears somewhere on the page     |

#### Pass/Fail Logging

Generated Python scripts include a built-in logging system:

- Each step is wrapped in `try/except` with `_record_step()` for pass/fail tracking
- **Terminal output** shows ✅/❌ icons with step descriptions in real time
- **Log file** is saved as `test_results_YYYYMMDD_HHMMSS.log`
- **Summary** prints at the end: `TEST SUMMARY: 34/35 steps passed, 1 failed`
- **Exit code** is `1` if any step failed, `0` if all passed

Example output:

```
✅  Step 1: Navigate to https://example.com — PASS
✅  Step 2: Assert page title is 'Example' — PASS
✅  Step 3: Typed 'admin' into username — PASS
❌  Step 4: Assert heading text contains 'Welcome' — FAIL  [Expected text 'Welcome' in 'Hello']

============================================================
TEST SUMMARY: 3/4 steps passed, 1 failed
============================================================
Failed steps:
  Step 4: Assert heading text contains 'Welcome'
    Error: Expected text 'Welcome' in 'Hello'
Full log saved to: test_results_20260329_160005.log
============================================================
```

#### Generated Python Code

Assertions use the same self-healing locator system as action steps:

```python
# Step 5: Assert heading text contains 'Hello Admin User'
assert_element_text(page, [
    {"strategy": "css", "value": "h1", "confidence": 0.8},
    {"strategy": "xpath", "value": "//h1", "confidence": 0.5},
], "Hello Admin User")

# Step 6: Assert page URL contains 'dashboard'
assert_page_url(page, "dashboard", "contains")

# Step 7: Assert exactly 2 checkboxes exist
assert_element_count(page, [
    {"strategy": "css", "value": "input[type='checkbox']", "confidence": 0.9},
], 2)
```

### Running Generated Playwright Scripts

```bash
pip install playwright
python3 test_recording.py                         # visible system Chrome
HEADLESS=1 python3 test_recording.py              # headless
BROWSER_CHANNEL=msedge python3 test_recording.py  # Edge
BROWSER_CHANNEL= python3 test_recording.py        # Playwright's bundled Chromium (playwright install chromium)
```

Step descriptions are escaped safely (quotes, backslashes, newlines), the summary uses the step description without a duplicated `Step N:` prefix, and assertions such as *Not Visible* raise on failure so the script exits with code `1`.

### Secrets in Recordings

With `webcure.recorder.maskSensitiveInputs` (default on), values typed into password fields and fields whose name/label looks secret (password, token, secret, API key, OTP, PIN, …) are:

- shown as `********` in `Recording.md` and the Output panel,
- **never written** to the generated Python/Helium script — the script calls `_secret("WEBCURE_SECRET_<n>", "Value for 'Password': ")`, which reads the environment variable `WEBCURE_SECRET_<n>` (n = step number) or prompts with `getpass` at run time.

```bash
WEBCURE_SECRET_3='s3cret' HEADLESS=1 python3 test_recording.py
```

Tool-call traces (`explorer_trace`) and the legacy API recorder apply the same redaction.

### Inserting Sleep Steps

To insert an explicit pause at a specific point during recording: Command Palette → **WebCure: Insert Wait Step**. You will be prompted for a duration in seconds. This adds a `time.sleep(N)` call at that exact position in the generated Python script.

For a uniform wait after **every** step, use the **default wait between steps** option at recording start instead.

### File Upload Recording

When the browser opens a native file-chooser dialog, WebCure:

1. Intercepts it automatically
2. Prompts you to enter the file path (or leave blank to record a placeholder)
3. Records the upload step with captured locators

The generated Python script emits an `upload_file()` call with self-healing locators, or a `# TODO` comment if no path was provided.

### Element Identification

The step recorder uses multiple heuristics to produce human-readable element names:

- **`<label for="...">` associations** — preferred for form fields
- **Parent `<label>` wrappers** — for fields wrapped inside labels
- **Adjacent table cell text** — for table-based layouts (e.g., `"Username:"` from a neighboring `<td>`)
- **Previous sibling text** — `<span>`, `<label>`, `<b>` elements before the input
- **Button value/text** — for `<button>` and `<input type="submit">`, the button's own text takes priority
- **ARIA attributes** — `aria-label`, `title`, `placeholder`
- **ARIA roles** — `role="menuitem"`, `role="option"`, etc. with parent menu trigger lookup via `aria-labelledby`
- **Element ID or name** — as a fallback

Each step also records CSS selector and XPath in HTML comments for reference.

### Radix UI / Portal-Based Component Support

The step recorder handles modern component libraries (Radix UI, shadcn/ui, etc.) that use `pointerdown` events and portal-rendered menus:

- **Dropdown triggers:** Captured via a "deferred pointerdown" strategy — the recorder captures every `pointerdown` on interactive elements, waits 400ms, and records it as a click only if no matching `click` event follows. This handles Radix UI DropdownMenu triggers that open a portal on `pointerdown`, causing the `click` to land on `document.body`.
- **Select options:** Radix UI Select options (`role="option"`) are removed from the DOM between `pointerdown` and `mouseup`, so the `click` event never fires on the option. The deferred pointerdown timer catches these and records the selection.
- **Menu items:** Elements with `role="menuitem"` (or `data-slot="dropdown-menu-item"` / `data-slot="select-item"`) are detected and the recorder walks up the DOM to find the parent `[role="menu"]` or `[role="listbox"]` container, then resolves the trigger label via `aria-labelledby`.

### CLI Access

The step recorder can also be started and stopped via the CLI, enabling AI agents to trigger recordings programmatically:

```bash
# Markdown mode (default)
node .webcure/cli.js startStepRecorder url=https://example.com
# Python mode with 1-second wait between steps
node .webcure/cli.js startStepRecorder url=https://example.com mode=python defaultWaitSeconds=1
# ... interact with the browser ...
node .webcure/cli.js stopStepRecorder

# Equivalent, via the explorer_record tool (also available to Copilot)
node .webcure/cli.js record action=start mode=both url=https://example.com
node .webcure/cli.js record action=status
node .webcure/cli.js record action=stop
```

### Automatic Stop on Browser Close

If you close the browser window while recording is active, the recorder:

1. Logs a final "Browser window closed" step (without a screenshot)
2. Waits for any pending steps to finish writing
3. Automatically stops recording and opens the Markdown preview

---

## API Script Recording & Python Playback (Legacy)

WebCure can record your browser actions and generate a Python script that replays them via the API server. This is the original recording method — for most use cases, [Browser Session Recording](#browser-session-recording) is recommended instead.

### Step 1: Install the Python Client

The `webcure` Python package lives in the `python/` directory of this repository. Install it once:

```bash
pip install /path/to/webcure/python
```

Or in development/editable mode:

```bash
pip install -e /path/to/webcure/python
```

This provides module-level convenience functions (`navigate`, `click`, `type_text`, etc.) that the generated scripts import.

### Step 2: Record Actions

1. Open the Command Palette (`Cmd+Shift+P`)
2. Run **WebCure: Record API Script (Legacy)**
3. Perform browser actions — navigate, click, type, resize, etc. using any WebCure command (Command Palette or Copilot)
4. Run **WebCure: Stop API Script Recording** (works even if the browser was closed during the session)

All actions are logged in the **WebCure Tools** Output channel. Start and stop recording events are also logged there with timestamps.

A new Python script opens in your editor with the recorded actions.

### Step 3: Run the Generated Script

The script needs the WebCure API server running to execute commands (the client finds the port and token in `.webcure/` automatically):

1. **Start the API server** — Command Palette → **WebCure: Start API Server** (or it auto-starts when you stop recording)
2. **Run the script:**

```bash
python recording.py
```

### Example Output

```python
#!/usr/bin/env python3
# Auto-generated by WebCure

import getpass
import os

from webcure import click, close_browser, navigate, resize_browser, type_text


def _secret(env_name: str, prompt: str) -> str:
    # Secrets are never stored in the script: read from the environment, else prompt.
    value = os.environ.get(env_name)
    return value if value is not None else getpass.getpass(prompt)


navigate("https://demo.testfire.net")
resize_browser("fullscreen")
click("ONLINE BANKING LOGIN")
type_text("admin", into="#uid")
type_text(_secret("WEBCURE_SECRET_1", "Value for '#passw': "), into="#passw")
click("#login > table > tbody > tr:nth-child(3) > td:nth-child(2) > input[type=submit]")
click("#btnGetAccount")
close_browser()
```

Values typed into password/secret-looking fields are replaced by `_secret(...)`, which reads `WEBCURE_SECRET_<n>` (n counts secrets in order) or prompts at run time.

The Python client automatically detects whether a target is a CSS selector (e.g., `#uid`, `.class`, `div > span`) or visible text (e.g., `"ONLINE BANKING LOGIN"`) and routes it to the correct Playwright locator strategy.

### Python Client API

The client discovers the API port and token automatically (`WEBCURE_PORT` / `WEBCURE_TOKEN`, then `api-port` / `api-token` in `WEBCURE_DIR`, `./.webcure` or any parent's `.webcure`, then `~/.webcure`).

```python
from webcure import WebCure, WebCureError

wc = WebCure()                                   # or WebCure(port=5678, token="...")
wc.invoke("navigate", {"url": "https://example.com"})   # → text result
rows = wc.data("extractTable", {"format": "json"})      # → structured data
res = wc.call("assert", {"kind": "title", "expected": "Example"})  # → full {ok, text, data, error}
print(wc.health(), wc.tools())

try:
    wc.invoke("click", {"text": "Does not exist"})
except WebCureError as e:
    print(e.code, e.hint)                        # NOT_FOUND, "Take explorer_snapshot …"
```

Module-level helpers (used by generated scripts): `navigate`, `click`, `double_click`, `right_click`, `hover`, `type_text`, `press_key`, `select_option`, `fill_form`, `upload_file`, `scroll_*`, `interact`, `evaluate`, `screenshot`, `snapshot`, `find`, `extract`, `get`, `assert_that`, `wait_for`, `wait_for_element`, `wait_idle`, `extract_table`, `open_menu`, `search`, tab/window helpers, plus `configure(port, host, token, timeout)` and `set_port()`.

Targets may be visible text or a CSS/XPath selector (auto-detected), or use an explicit prefix: `css=`, `xpath=`, `text=`, `label=`, `placeholder=`, `testid=`, `ref=` or `role=button[name=Save]`.

```python
import webcure
webcure.open_menu("Admin > Identity Repository > Users")
webcure.search("jdoe")
webcure.assert_that("visible", "role=row[name=jdoe]")
print(webcure.extract_table(fmt="markdown"))
```

---

## JSON Script Runner

Execute multi-step automation scripts with variables, capture patterns, and retry logic.

### Script Format

```json
{
  "name": "Login and verify dashboard",
  "stopOnError": true,
  "retries": 1,
  "retryDelay": 2000,
  "variables": {
    "baseUrl": "https://example.com",
    "username": "admin"
  },
  "steps": [
    {
      "command": "navigate",
      "args": { "url": "${baseUrl}/login" }
    },
    {
      "command": "typeText",
      "args": { "text": "${username}", "into": "Username" }
    },
    {
      "command": "click",
      "args": { "target": "Sign In" }
    },
    {
      "command": "find",
      "args": { "text": "Dashboard" },
      "captureRef": "dashRef"
    },
    {
      "command": "interact",
      "args": { "action": "click", "ref": "${dashRef}" }
    }
  ]
}
```

### Running Scripts

- **Command Palette:** `Cmd+Shift+P` → **WebCure: Run Script** → select a `.json` file
- **CLI:** `node .webcure/cli.js runScript file=/path/to/script.json`

### Features

| Feature         | Description                                                          |
| --------------- | -------------------------------------------------------------------- |
| Variables       | Define at script level, use `${varName}` in any step arg             |
| captureRef      | Auto-extract `[ref=eN]` from step output into a variable             |
| capturePattern  | Regex with capture group to extract values from output text          |
| captureValue    | Map `{ variableName: "property.path" }` to extract structured values |
| Retries         | Script-level `retries` + `retryDelay` with per-step overrides        |
| stopOnError     | Continue or halt on failure (default: true, per-step override)       |
| Command Aliases | Both `camelCase` and `snake_case` accepted                           |

---

## Configuration

Open Settings (`Cmd+,` / `Ctrl+,`) and search for **webcure**. Browser settings apply the next time the browser launches.

| Setting                                | Default     | Description                                                                                 |
| -------------------------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| `webcure.bridge.enabled`               | `true`      | Enable the file bridge used by `.webcure/cli.js`                                            |
| `webcure.bridge.folder`                | `""`        | Bridge/state folder. Empty = `<first workspace folder>/.webcure` (or `~/.webcure` with no workspace) |
| `webcure.api.enabled`                  | `false`     | Start the HTTP API on activation                                                            |
| `webcure.api.port`                     | `5678`      | API port (next free port is used if busy; see `.webcure/api-port`)                          |
| `webcure.api.host`                     | `127.0.0.1` | Loopback address; non-loopback hosts are refused                                            |
| `webcure.browser.channel`              | `chrome`    | `chrome`, `msedge`, `chromium` (Playwright's bundled build) and other Chrome/Edge channels   |
| `webcure.browser.headless`             | `false`     | Run headless                                                                                |
| `webcure.browser.viewport.width`       | `1280`      | Viewport width (set width or height to `0` to use the window size)                          |
| `webcure.browser.viewport.height`      | `800`       | Viewport height                                                                             |
| `webcure.browser.userDataDir`          | `""`        | Persistent profile directory (keeps cookies/SSO between launches); empty = fresh profile    |
| `webcure.browser.args`                 | `[]`        | Extra browser command-line arguments                                                        |
| `webcure.browser.followPopups`         | `true`      | Switch to popups/new tabs opened by the page automatically                                  |
| `webcure.browser.actionTimeout`        | `10000`     | Default timeout (ms) for element actions                                                    |
| `webcure.downloads.dir`                | `""`        | Where downloads are saved (empty = `~/Downloads`)                                           |
| `webcure.allowEvaluate`                | `true`      | Allow `explorer_evaluate` to run JavaScript                                                 |
| `webcure.recorder.maskSensitiveInputs` | `true`      | Keep password/secret values out of recordings and generated scripts                         |
| `webcure.profile`                      | `auto`      | Site profile: `auto` (by URL), `saviynt` or `generic`                                       |
| `webcure.maxOutputChars`               | `40000`     | Maximum characters returned to the model per tool call                                      |

### Environment Variables

| Variable                     | Used by                    | Description                                                                 |
| ---------------------------- | -------------------------- | --------------------------------------------------------------------------- |
| `WEBCURE_BROWSER`            | Extension                  | Overrides `webcure.browser.channel` (legacy name `WEBEXPLORER_BROWSER` still works) |
| `WEBCURE_HEADLESS`           | Extension                  | `1`/`true` overrides `webcure.browser.headless`                             |
| `WEBCURE_DIR`                | CLI, Python client         | Bridge folder to use instead of searching for `.webcure/`                    |
| `WEBCURE_TOKEN`, `WEBCURE_PORT` | Python client           | API token / port (otherwise read from `api-token` / `api-port`)             |
| `HEADLESS`, `BROWSER_CHANNEL`| Generated test scripts     | Run headless; pick `chrome` (default), `msedge`, or `""` for bundled Chromium |
| `WEBCURE_SECRET_<n>`         | Generated test scripts     | Value for the masked secret typed at step *n* (prompted if unset)           |

---

## Development

### Build from Source

```bash
cd ~/Developer/webcure
npm install
npm run compile        # tsc → out/, copies cli-template.js
npm run watch          # recompile on change
npm run package        # build webcure-<version>.vsix
```

### Run in Extension Development Host

1. Open the `webcure/` folder in VS Code
2. Press `F5`
3. A new VS Code window opens with the extension loaded
4. Open the Command Palette and type "WebCure" to test commands

### Adding or changing a tool

1. Edit the schema/description in `src/bridge/tool-schemas.ts` and, for a new tool, add its entry (bridge key, read-only flag, aliases) to `src/bridge/command-map.ts` and its implementation to `src/tools/registry.ts`.
2. Run `npm run sync:tools` to regenerate `contributes.languageModelTools` / `languageModelToolSets` in `package.json` (`npm run check:tools` fails if they are stale).
3. If you changed `src/bridge/cli-template.js`, run `npm run sync:cli` to update the copy at `../.webcure/cli.js` (pass another path as an argument, or `--check` to only report drift). The extension also refreshes `.webcure/cli.js` in each workspace on activation.

### Project Structure

```
webcure/
├── src/
│   ├── extension.ts            # Activation: tools, bridge, API, commands, context keys
│   ├── tools.ts                # Core tools (navigate, click, type, snapshot, fill form, …)
│   ├── browserManager.ts       # Browser lifecycle, popups, dialogs, console/network, downloads
│   ├── apiServer.ts            # Loopback, token-protected HTTP API
│   ├── constants.ts, types.ts
│   ├── core/
│   │   ├── settings.ts         # Typed access to webcure.* settings + env overrides
│   │   ├── targeting.ts        # Unified element targeting (ref/role/label/text/…/frame/within)
│   │   ├── snapshot.ts         # Snapshot refs and filtering
│   │   ├── errors.ts           # ToolError + error codes
│   │   └── trace.ts            # Tool-call trace, redaction, Python export
│   ├── profiles/index.ts       # Site profiles (saviynt, generic)
│   ├── tools/
│   │   ├── registry.ts         # Tool registry, dispatch, LM registration
│   │   ├── common.ts           # Shared helpers (paths, results, confirmations)
│   │   ├── app-tools.ts        # open_menu, search, wait_idle, extract_table
│   │   ├── extra-tools.ts      # get, assert, scroll, mouse, frames, highlight, pdf, storage, emulate, …
│   │   ├── session-tools.ts    # session, downloads, wait_for_response, network_request
│   │   ├── control-tools.ts    # record, trace, batch
│   │   └── scrape-tools.ts     # scrape_menu, scrape_page
│   ├── bridge/
│   │   ├── tool-schemas.ts     # Source of truth for LM tool schemas
│   │   ├── command-map.ts      # LM name ↔ bridge name, legacy command translation
│   │   ├── file-bridge.ts      # Protocol v2 (requests/ → responses/, heartbeat) + v1 fallback
│   │   └── cli-template.js     # CLI (copied to .webcure/cli.js)
│   └── recorder/
│       ├── action-log.ts, script-generator.ts   # Legacy API script recorder
│       ├── step-recorder.ts                     # Step recorder (Markdown, Playwright, Helium)
│       └── element-rules-engine.ts              # W3C/ARIA element classification engine
├── scripts/
│   ├── sync-package-json.ts    # npm run sync:tools / check:tools
│   ├── sync-cli.js             # npm run sync:cli
│   └── run-unit-tests.js       # test runner (tsx + vscode mock)
├── python/webcure/             # Python client (client.py, __init__.py)
├── tests/
│   ├── unit/                   # core, transport, browser, step-recorder, tools, element-rules-engine
│   ├── fixtures/app.html       # Local fixture app used by browser tests
│   ├── mocks/                  # vscode API mock for running outside VS Code
│   └── integration/            # Python live-site tests
├── docs/agent-instructions.md  # Prompt snippet for agents
├── CHANGELOG.md
└── package.json
```

---

## Testing

```bash
npm test                 # check:tools + compile + all unit test files
npm run test:unit        # compile + all unit test files
node scripts/run-unit-tests.js browser transport   # only files matching these names
```

| File                                  | What it covers                                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `tests/unit/core.test.ts`             | Tool metadata ↔ schemas ↔ `package.json`, settings declared, command map, selector heuristics, trace redaction & Python export, snapshot filtering, menu-path parsing, table formatting, session path safety, legacy generator, recorder secrets |
| `tests/unit/transport.test.ts`        | CLI argument parsing; real `cli.js` ↔ file bridge v2 round trips (concurrency, errors, exit codes, not-running detection); HTTP API auth (401/403/400), token file permissions, Python client |
| `tests/unit/browser.test.ts`          | ~30 tools end-to-end against `tests/fixtures/app.html` in headless Chromium (refs, targeting, forms, dialogs, iframes, popups, uploads, downloads, tables, menus, search, waits, network, storage, emulation, batch, trace, sessions) and generated Python scripts executed with Python Playwright |
| `tests/unit/step-recorder.test.ts`, `tools.test.ts`, `element-rules-engine.test.ts` | Recorder, legacy bridge mapping and element rules engine |

The browser tests use Playwright's bundled Chromium by default (`npx playwright install chromium`); set `WEBCURE_BROWSER=chrome` to use the system browser instead. The generated-script tests need `pip install playwright` and are skipped (with a message) if it is missing.

Python live-site integration tests (need internet):

```bash
python3 tests/integration/live_engine_test.py
python3 tests/integration/test_assertions.py
python3 tests/integration/test_recorded_assertions.py
```

---

## Troubleshooting

### Extension doesn't activate

- VS Code must be 1.101 or later
- Check Output panel → **WebCure Tools**

### Browser doesn't launch

- Default channel is system **Chrome**. Install Chrome or Edge, or set `webcure.browser.channel` (or `WEBCURE_BROWSER`) to `msedge` or `chromium` (after `npx playwright install chromium`).
- `explorer_install` / `node .webcure/cli.js install` reports what is configured and how to install it.
- If you use `webcure.browser.userDataDir`, make sure no other browser instance is using the same profile.

### Copilot doesn't use the tools

- Use Agent mode and make sure the WebCure tools are enabled in the tools picker
- Reference them explicitly with `#webcure`, `#webcureRead` or `#explorer_navigate`

### CLI says "WebCure is not running" (exit code 3)

- VS Code must be open with the extension active on the workspace that owns `.webcure/` (check `node .webcure/cli.js status`)
- `webcure.bridge.enabled` must be `true`; if `webcure.bridge.folder` is set, run the CLI from that folder or set `WEBCURE_DIR`

### HTTP API returns 401 / 403

- 401: send `Authorization: Bearer $(cat .webcure/api-token)` (or use **WebCure: Copy API Token**)
- 403: call it from a script, not from a web page (requests with an `Origin` header are refused), and use `127.0.0.1`/`localhost`

### .vsix build fails

- Run `npm install` first
- If `vsce` is not found: `npx @vscode/vsce package`
