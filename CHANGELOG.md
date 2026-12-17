# Changelog

## 1.1.0

### New Language Model tools (28 → 49)

- **Reading & verifying:** `explorer_get`, `explorer_assert`, `explorer_extract_table`, `explorer_page_info`, `explorer_frames`, `explorer_highlight`, `explorer_pdf`.
- **Waiting:** `explorer_wait_idle` (spinners + XHR/fetch), `explorer_wait_for_response`.
- **Acting:** `explorer_scroll`, `explorer_mouse`.
- **State & diagnostics:** `explorer_session` (save/load login sessions), `explorer_storage` (cookies, local/session storage), `explorer_emulate` (color scheme, media, reduced motion, offline, geolocation, headers), `explorer_downloads`, `explorer_network_request`.
- **App-aware:** `explorer_open_menu` (menu paths such as `Admin > Identity Repository > Users`), `explorer_search`.
- **Automation:** `explorer_record` (step recorder as a tool), `explorer_trace` (record tool calls, export Markdown/JSON/Python), `explorer_batch` (many steps in one call).
- Tool sets `#webcure` (all tools) and `#webcureRead` (read-only inspection).

### Improved tools

- Unified targeting for every element tool: `ref`, `role`+`name`, `label`, `text`, `placeholder`, `testId`, `selector` (CSS/XPath), with `exact`, `nth`, `frame`, `within`, `near`/`above`/`below`/`toLeftOf`/`toRightOf`.
- Structured error codes with hints (`NOT_FOUND`, `AMBIGUOUS`, `NOT_VISIBLE`, `DISABLED`, `TIMEOUT`, `ASSERTION_FAILED`, …); missing elements fail fast.
- `explorer_navigate` supports `action=back/forward/reload` and `newTab`; `explorer_tabs` sees popups; `explorer_resize` presets `desktop`/`tablet`/`mobile`/`fullscreen`.
- `explorer_snapshot` gains `interactiveOnly`, `within=<text>`, `maxDepth`, `maxChars`.
- `explorer_fill_form` infers field types (textbox, checkbox, radio, combobox, slider) when `type` is omitted; `explorer_select_option` handles custom comboboxes.
- `explorer_click` supports `double`, `button`, `modifiers`; `explorer_type` supports `submit`, `slowly`, `append`.
- `explorer_handle_dialog` pre-arms the next dialog and reports the last one.
- Screenshots are returned to the model as images where VS Code supports it.
- Output limited by `webcure.maxOutputChars` with narrowing hints.
- Confirmations for state-changing tools; read-only tools never prompt.

### Saviynt

- Site profiles (`webcure.profile`: `auto`, `saviynt`, `generic`) for menus, grids, search boxes and busy indicators (MUI, DataTables, blockUI).

### File bridge & CLI

- Protocol v2: per-request files in `requests/` and `responses/`, atomic writes (mode 0600), sequential execution, heartbeat in `bridge.json`; concurrent clients are safe. v1 `input.json`/`output.json` still accepted.
- New CLI: `key=value` parsing with typed values, `--input='<json>'`, `--text`, `--timeout`, `status`, `tools`; exit codes 0/1/2/3; detects a stopped VS Code within ~3 s.
- All legacy bridge commands keep working and are translated to the new tools.
- `webcure.bridge.folder` setting.

### HTTP API & Python client

- API is loopback-only, rejects browser `Origin`s and foreign `Host` headers, and requires a token (`.webcure/api-token`, `Authorization: Bearer` or `X-WebCure-Token`). Bound port written to `.webcure/api-port`. New command **WebCure: Copy API Token**.
- Python client 1.1: automatic token/port discovery, `call()`/`data()`, `WebCureError` with code and hint, new helpers (`get`, `assert_that`, `wait_idle`, `extract_table`, `open_menu`, `search`, `fill_form`, `upload_file`, …) and target prefixes (`css=`, `xpath=`, `label=`, `testid=`, `ref=`, `role=button[name=Save]`).

### Recorder

- Secrets typed into password/secret fields are masked in Markdown and never written to generated scripts (Playwright, Helium and the legacy API recorder); scripts read `WEBCURE_SECRET_<n>` or prompt.
- Python generation escapes descriptions safely; summaries no longer repeat `Step N:`; `assert not visible` fails correctly; element ids such as `:r1:` are located correctly.
- Generated scripts honour `HEADLESS` and `BROWSER_CHANNEL`.
- Context keys `webcure.recording` / `webcure.stepRecording`; recorder commands and `Cmd+Shift+A` only appear while recording.

### Settings

- New: `browser.channel`, `browser.headless`, `browser.viewport.width/height`, `browser.userDataDir` (persistent profile), `browser.args`, `browser.followPopups`, `browser.actionTimeout`, `downloads.dir`, `allowEvaluate`, `recorder.maskSensitiveInputs`, `profile`, `maxOutputChars`, `bridge.folder`. Env overrides `WEBCURE_BROWSER`, `WEBCURE_HEADLESS`.

### Development

- `src/bridge/tool-schemas.ts` is the single source of truth; `npm run sync:tools` regenerates `package.json` and `npm run check:tools` detects drift. `npm run sync:cli` keeps `.webcure/cli.js` in sync with the template.
- New test suites: `core`, `transport` (real CLI ↔ bridge, API auth, Python client) and `browser` (fixture app in headless Chromium, generated Python scripts executed). `npm test` runs everything.
- Requires VS Code 1.101+.
- Building and packaging now require Node.js 22+ (`.nvmrc`). `tsx` was upgraded (esbuild 0.28), and `overrides` pin patched `glob`, `minimatch` and `css-what` inside `@vscode/vsce`, so `npm audit` reports 0 vulnerabilities. `css-what` 8 is ESM-only, so `vsce` fails with `ERR_REQUIRE_ESM` on older Node.
