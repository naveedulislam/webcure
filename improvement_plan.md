# WebCure — Improvement Plan

> **Temporary working document.** It comes from a full code review of `webcure` (v1.0.0, 15 commits, latest "Added helium for Record Browser Session") and the deployed CLI at `/Users/naveed/Developer/.webcure/cli.js`. Delete it, or move it into `status/`, once the work is tracked elsewhere.

---

## 0. Executive summary

WebCure works well for its main purpose: an agent drives a real, logged-in Chrome against Saviynt and other web apps through LM tools (`explorer_*`) or the file-bridge CLI (`.webcure/cli.js`). After a year of feature growth, four groups of problems have built up.

1. **Security**
   - The optional HTTP API server can be driven by *any website* open in the user's browser. It allows `CORS: *`, has no auth, and does not check Content-Type. That website can then run `evaluate` inside the logged-in Saviynt session.
   - The step recorder writes **plain-text passwords** into Markdown logs and generated scripts.
2. **Bridge/CLI reliability**
   - Result writes are not atomic.
   - Concurrent commands are dropped.
   - There are no request IDs.
   - The fixed 30s timeout is too short for some commands.
   - Weak argument parsing breaks array and JSON parameters.
   - Every result reports `status: ok`, even when the tool failed.
3. **Tool quality**
   - Positional-filter logic is duplicated in four places.
   - The click timeout masks the real error.
   - `Type` uses the deprecated `elementHandle.type`.
   - Snapshot refs are fragile.
   - There is no iframe support.
   - Read-only tools ask for confirmation on every call.
   - Results are unstructured.
4. **Missing capabilities**
   - Persistent login/profile (Saviynt SSO every session).
   - Frames, downloads, network response bodies, table/grid extraction with pagination.
   - Assertions/verification for the agent.
   - Recording control from the agent.
   - CLI ↔ LM tool parity.

The plan below is grouped by theme. Each item has an ID, priority (**P0** fix now → **P3** nice-to-have), and file references.

**Baseline (verified during review):**
- `npm run test:unit` passes 57/57.
- `tsc --noEmit` is clean.
- `tests/unit/element-rules-engine.test.ts` exists but is **not** run by `test:unit`.

**CLI sync rule:** `src/bridge/cli-template.js` is the single source of truth. `writeCLIScript()` copies it to `<workspace>/.webcure/cli.js` on every activation. That is why `/Users/naveed/Developer/.webcure/cli.js` and `webcure/.webcure/cli.js` are byte-identical to the template today. Every CLI change in this plan goes into **`cli-template.js`**, and then:
1. Run `npm run compile`, which copies it into `out/`.
2. Reload VS Code, or copy it manually, so `/Users/naveed/Developer/.webcure/cli.js` is regenerated.
3. Add a `CLI_VERSION` constant to the template. The extension checks it in `writeCLIScript` and also reports it in `status` (see B-10), so a stale cli.js is detectable.

---

## 1. P0 — Security and data-leak fixes

| ID | Issue | Where | Fix |
|---|---|---|---|
| S-1 | **API server is open to any website (CSRF → RCE in the page).** It sets `Access-Control-Allow-Origin: *` and has no auth. `/invoke` does `JSON.parse(body)` whatever the Content-Type, so a `text/plain` "simple request" from any web page bypasses preflight and can call `evaluate`, `navigate`, `fileUpload`, etc. against the logged-in session. | `src/apiServer.ts:84-86`, `:130` | (a) Generate a random token on start. Store it in `context.secrets` and write it to `.webcure/api-token`, which is gitignored. Require an `Authorization: Bearer` or `X-WebCure-Token` header. (b) Reject any request whose `Content-Type` is not `application/json`. (c) Drop the CORS headers entirely. If browser access is ever needed, use an explicit allow-list. (d) Reject requests that have an `Origin` header unless the origin is allow-listed. (e) Check `Host` is `127.0.0.1:<port>`/`localhost:<port>` to stop DNS rebinding. (f) Update `python/webcure/client.py` to read the token from `.webcure/api-token` or `WEBCURE_TOKEN`. |
| S-2 | **Passwords recorded in plain text.** The `change` listener sends `{ value: target.value }` as `extras`. `describeAction` prefers `extras.value` over `extractInputValue()`, which masks passwords, so the log shows `Typed 'S3cret!' into 'Password'`. The raw value is also spread into the step, then into `Recording.md` and the generated `self_healing_fill(..., "S3cret!")`. | `step-recorder.ts:454` (change listener), `element-rules-engine.ts:627`, `:501` | Detect `input[type=password]`, and optionally fields whose name/label matches `/pass|secret|token|otp|pin/i`, in the wiring script. Record `value: null, sensitive: true`. In Python, emit `os.environ["WEBCURE_PASSWORD_<n>"]` or `getpass.getpass()`. In Markdown, show `********`. Add a setting `webcure.recorder.maskSensitiveInputs` (default `true`). |
| S-3 | `evaluate` is exposed to the agent and the bridge with no guardrails. The bridge runs without any VS Code confirmation. | `tools.ts` EvaluateTool (~744), `file-bridge.ts` | Keep the tool, but (a) keep its LM confirmation even after removing confirmations from read-only tools (see T-12), (b) add a setting `webcure.allowEvaluate` (default `true`) that the bridge and API also honor, and (c) log every evaluate to the output channel. |
| S-4 | `ensureGitignore()` edits the user's `.gitignore` silently and uses a naive substring check. | `file-bridge.ts` | Instead, write `.webcure/.gitignore` containing `*`. This is self-contained and never touches the user's file. |
| S-5 | Screenshots, downloads and bridge files can contain sensitive Saviynt data. They are written to `/tmp/webexplorer-*` and `~/Downloads` with default permissions. | `tools.ts` Screenshot (~647), `browserManager.ts:133` | Write into `.webcure/artifacts/` (gitignored), with `0o600` permissions on bridge files. Rename the temp prefix to `webcure-`. |

---

## 2. P0/P1 — Bugs to fix

### 2.1 Bridge and CLI (file-bridge.ts + cli-template.js)

| ID | Pri | Bug | Where | Fix |
|---|---|---|---|---|
| B-1 | P0 | `writeResult` is not atomic. The CLI can read half-written JSON and fail with a parse error. | `file-bridge.ts` writeResult | Write to `output.json.tmp`, then `fs.renameSync` it into place, which is atomic on the same FS. The CLI should retry a JSON parse failure for about 200ms before giving up. |
| B-2 | P0 | **Concurrent commands are lost.** If `input.json` arrives while `processing === true`, it returns early, and `finally` never checks for it again. The second CLI call hangs until timeout. | `file-bridge.ts:83`, `:124-181` | Use a real FIFO queue. Better still, use the request-file protocol in B-4, where each request is its own file and the watcher drains the directory. |
| B-3 | P1 | `fs.watch` alone is unreliable on macOS (missed or duplicated events, editors' atomic saves). | `file-bridge.ts:82` | Add a `setInterval` poll (about 250ms) as a fallback, and de-duplicate by request id. |
| B-4 | P0 | **No request correlation.** A timed-out command's late output can be read as the next command's result. | protocol | **Protocol v2:** the CLI writes `requests/<id>.json` containing `{id, command, args, timeoutMs, cliVersion}`. The extension writes `responses/<id>.json`. The CLI polls for its own id and deletes it afterwards. Keep accepting v1 `input.json` for one release. |
| B-5 | P0 | **Results always report `status:'ok'`.** Tools return error *text* instead of throwing, for example "Element not found". The CLI therefore exits 0 and the agent cannot branch on failure. | `file-bridge.ts`, all tools | Return structured results: `{ ok, error?: {code, message}, data?, text }` (see A-3). The CLI exits `1` on `ok:false` and `2` on timeout. It prints `text` to stdout and errors to stderr. |
| B-6 | P1 | Fixed timeouts: 30s, or 300s for `runScript`. There is no override, so long waits, scrapes and recorder commands fail. | `cli-template.js` | Add a global `--timeout=<sec>` flag and `WEBCURE_TIMEOUT` env var. Default per command (wait, scrape → 120s). The extension echoes the effective timeout. |
| B-7 | P1 | Weak argument parsing. Only `/^\d+$/` is converted (no negatives or floats). `fields=[...]` and `paths=a,b` stay strings, but the tools expect arrays. | `cli-template.js:~110` | Parse numbers with `/^-?\d+(\.\d+)?$/`, and booleans. If a value starts with `[` or `{`, `JSON.parse` it. Support `@file.json` to load args from a file. Keep a per-command schema for array parameters (`paths`, `values`) so comma-separated input still works. Validate against the same schema used by the LM tool (A-2). |
| B-8 | P1 | The HELP text is out of date. It lists `launchBrowser headless=true`, which is ignored. It omits `setDialogAction`, `tabs`, `drag`, `resize`, `close`, `navigateBack`, `install` and the assertion commands. | `cli-template.js` HELP | Generate HELP from the shared tool registry (A-1). The extension can serve it via a `help` command so it never drifts. Keep an offline fallback in the template. |
| B-9 | P1 | `getPageInfo`, `getPageContent` and `getPageText` call `BrowserManager.getPage()`, which *launches* a browser, so the documented `running:false` branch never happens. | `file-bridge.ts:255-340` | Use `getExistingPage()`. Return `{running:false}` when it is null. Apply the same rule to every read-only command. |
| B-10 | P1 | `status` does not report CLI and extension versions, the bridge protocol version, the workspace path or browser state. | `file-bridge.ts` | Add those fields. Warn when `cliVersion` does not match. |
| B-11 | P1 | `highlight` uses `document.querySelector(text)`, which throws on plain text. Its textContent fallback matches `<html>` first. | `file-bridge.ts` highlight | Resolve the target through the shared `resolveTarget()` (A-2). Then draw an overlay with `locator.evaluate`, and remove it after N ms. |
| B-12 | P2 | `doubleClick` and `rightClick` accept only `text=`. | `file-bridge.ts` | Route both to `ClickTool` with `double`/`button`, using the unified target (ref/selector/text/positional). |
| B-13 | P2 | When `toolInstances` is null (activation race), commands fall through to "Unknown command". | `file-bridge.ts` | Return `{ok:false, error:{code:'NOT_READY'}}` instead. |
| B-14 | P2 | Only `workspaceFolders[0]` is used, and there is no bridge without a workspace. | `file-bridge.ts`, `step-recorder.ts:59` | Add a setting `webcure.bridge.folder` (default: first workspace folder, falling back to `~/.webcure`). The CLI looks for `.webcure` by walking up from cwd, then falls back to `~/.webcure`. |
| B-15 | P2 | The bridge calls `recordAction()` for every command, including read-only ones like `snapshot`/`getPageInfo`. This pollutes the legacy action log. | `file-bridge.ts:246+` | Record only mutating commands, using a registry flag `readOnly` (A-1). |
| B-16 | P1 | Assertion commands are not reachable from the CLI or bridge (a known limitation in status_09). | | They become available through the new `explorer_assert` tool (N-2) and `assert*` CLI commands. |

### 2.2 Extension / API server

| ID | Pri | Bug | Where | Fix |
|---|---|---|---|---|
| E-1 | P1 | `onDidChangeConfiguration` calls `apiServer.start()` without a catch. A port-in-use error becomes an unhandled rejection. | `extension.ts` ~200 | Wrap it in try/catch and show an error with a "Change port" action. |
| E-2 | P1 | LM tools are registered with **new instances** (`new ClickTool()` …), separate from the shared `toolInstances` used by the bridge, API and runScript. The tool map is duplicated in three places. | `extension.ts:157-185`, `apiServer.ts`, `file-bridge.ts:~195` | Use a single registry (A-1). |
| E-3 | P1 | Copilot LM tool invocations are never recorded in the action log or step recorder. Only bridge and test commands are. | `extension.ts` | Wrap registry dispatch so every invocation, whatever the caller, can be logged (output channel + optional JSONL trace, see N-14). |
| E-4 | P2 | The `runScript` `isFailureOutput()` regex heuristic treats extracted text that contains "not found"/"Invalid" as a failure. | `extension.ts` ~420 | Use the structured `ok` flag (B-5). |
| E-5 | P2 | The `startStepRecorder` default URL is hard-coded to `demo.testfire.net`. | `extension.ts` | Default to the current page URL, or else the last used URL (`globalState`), or else empty. |
| E-6 | P2 | The `testTypeFromFile` command passes `params.text` as the locator (copy/paste bug). | `extension.ts` | Pass `params.filePath` and the target fields correctly. |
| E-7 | P2 | The `cmd/ctrl+shift+a` keybinding (`assertElement`) has no `when` clause, so it steals the shortcut everywhere. `setContext` is never used. | `package.json` | Set `webcure.recording` and `webcure.browserOpen` contexts. Add `"when": "webcure.recording"`. Also add a `when` on the recorder commands in the command palette. |

### 2.3 Browser manager

| ID | Pri | Bug | Where | Fix |
|---|---|---|---|---|
| M-1 | P0 | No handling for `browser.on('disconnected')` or `context.on('close')`. After the user closes Chrome, the cached `browser`/`page` are stale. The next call fails or hangs, and the step recorder cannot stop (see R-1). | `browserManager.ts` | Reset all state on disconnect, fire a `onDidClose` event (recorder, status bar), and relaunch lazily. |
| M-2 | P1 | `context.on('page')` is not wired. Popups and `target=_blank` windows (common in Saviynt: request details, reports) are not tracked. Console/network/dialog listeners are not attached. | `browserManager.ts` | Attach `wirePage(page)` on every new page. Optionally auto-switch to a popup (setting `webcure.followPopups`). The `tabs` tool lists all pages. |
| M-3 | P1 | `selectTab` does not wire events or clear refs, so refs from the old tab resolve on the wrong page. | `browserManager.ts`, `tools.ts` Tabs (~957) | Scope refs per page (keyed by page). Clear them on switch and navigation. |
| M-4 | P1 | Element refs are stored as `ElementHandle`s. They go stale after navigation or re-render and are never disposed (memory leak). | `browserManager.ts`, Snapshot/Find | Switch to `aria-ref` locators via `_snapshotForAI()` (T-6), or store *locator descriptors* rather than handles. If handles stay, call `dispose()` when refs are cleared. |
| M-5 | P2 | Console and network buffers are unbounded, and network entries have no status, timing or body. | `browserManager.ts` | Use ring buffers (for example 500 entries). Store `{method,url,status,resourceType,timing,reqHeaders?,respHeaders?}` and keep a lazily fetched response body for N-6. |
| M-6 | P2 | The browser channel comes from the legacy env var `WEBEXPLORER_BROWSER`. Headless mode and the viewport (1280x800) are fixed. | `browserManager.ts:58-70` | Add settings `webcure.browser.channel` (chrome / msedge / chromium), `webcure.browser.headless`, `webcure.browser.viewport` (or `null` = window size), `webcure.browser.args`, and `webcure.browser.slowMo`. Honor `launchBrowser headless=` in the CLI. |
| M-7 | P2 | Downloads are saved to `~/Downloads` and are not configurable or reported. | `browserManager.ts:133` | Add a setting `webcure.downloads.dir` (default `.webcure/downloads`). Record each download in a list exposed by N-5. |

### 2.4 Tools (tools.ts)

| ID | Pri | Bug | Where | Fix |
|---|---|---|---|---|
| T-1 | P0 | **Click masks real errors.** A manual 5000ms timer races Playwright's 6000ms timeout, and *every* error is reported as "Click timed out after 5000ms". | `tools.ts:314-322` | Remove the manual race. Use `locator.click({timeout})` with a configurable timeout, and report Playwright's real message (intercepted by overlay, detached, not visible, …). |
| T-2 | P1 | Click does not wait for the page to settle afterwards (SPA navigation, XHR), so the next snapshot is stale. | Click | Add an optional `waitFor: 'none'|'load'|'networkidle'|'domcontentloaded'` (default: a short settle of `waitForLoadState('domcontentloaded')` plus a 300ms quiet period). Apply the same to `interact`, `press_key` (Enter) and `select_option`. |
| T-3 | P1 | `Type` uses the deprecated `elementHandle.type()`. The parameter `text` is the *locator*, which confuses the model. | `tools.ts:383-415` | Use `locator.fill()` by default, or `pressSequentially({delay})` when `slowly:true`. Accept the unified target schema (`ref/selector/text/label/placeholder`) and keep `text` as a deprecated alias. Add `submit:true` (press Enter) and `clear:false`. |
| T-4 | P1 | Positional-filter logic (below / above / toRightOf / toLeftOf / near) is copy-pasted in `findElementByUnifiedTarget`, `TypeFromFile`, `Interact` and `Find`. Only one positional argument is honored. `getByText().first()` can pick hidden elements. | `tools.ts:~75`, TypeFromFile, Interact (~1179), Find (~1014) | Extract one `resolveTarget(page, target): Locator` (A-2) that combines all positional constraints, filters with `:visible`, sorts by distance, and supports `nth`. |
| T-5 | P1 | `WaitFor text` uses `getByText().waitFor` without `.first()`, so multiple matches cause a strict-mode error. `WaitForElement` silently ignores positional arguments. | WaitFor (~542), WaitForElement (~2273) | Use `.first()` with `:visible`, and route through `resolveTarget`. Merge the two wait tools into one `explorer_wait_for`, keeping the old name as an alias. Add `textGone`, `urlMatches`, `networkIdle` and `responseMatches`. |
| T-6 | P1 | Snapshot refs map heuristically by text-matching `ariaSnapshot` output against `querySelectorAll`. This is unreliable with duplicate labels, which are very common in Saviynt grids. | Snapshot (~835) | Use `page._snapshotForAI()`, which is available in the installed playwright-core 1.58 (`lib/client/page.js:703`). Its refs resolve with `page.locator('aria-ref=eN')`, the same mechanism as playwright-mcp. Guard it with a feature-detect, falling back to the current logic. Pin the playwright-core version (§7) because this API is private. |
| T-7 | P1 | **No iframe/frame support** in any tool (TinyMCE editors and some Saviynt legacy pages are iframes). There is no shadow-DOM handling in the custom scrapers. | all | Add an optional `frame` field (`name`, `url` substring, or selector chain like `iframe#x >> iframe.y`) to the unified target. The `_snapshotForAI` refs already cross frames. Have `scrape_page` and `extract` walk `page.frames()`. |
| T-8 | P1 | `FileUpload` without a selector waits 5s for a `filechooser` that nothing triggers. | FileUpload (~777) | Accept a `trigger` target. Wrap it in `page.waitForEvent('filechooser')`, click the trigger, then `setFiles`. Otherwise fall back to `setInputFiles` on the first `input[type=file]`, which may be hidden. |
| T-9 | P2 | `ScrapePage` has several problems: the `label[for="${id}"]` lookup is not `CSS.escape`d (MUI ids like `:r1:` break it); table detection only finds `<tr>`; `[class*="table"]` over-matches and creates duplicates; there is no pagination. | ScrapePage (~1878) | Use `CSS.escape`. Detect `role=grid/table/treegrid` with `role=row/gridcell/columnheader` (MUI DataGrid, AG-Grid, Saviynt grids), and de-duplicate by node identity. Move pagination to N-7. |
| T-10 | P2 | `ScrapeMenu` contains Saviynt-specific class heuristics (`MenuItem_level3Text`, jss classes) mixed with generic logic. | ScrapeMenu (~1336) | Split it into a generic ARIA menu walker plus a pluggable "site profile" (A-5) for Saviynt. |
| T-11 | P2 | `Screenshot` returns only a file path, so the model cannot *see* the page. | Screenshot (~647) | Return a `LanguageModelDataPart.image(png)` along with the path. This requires a VS Code engine bump (§7). Add `ref`/`selector` element screenshots, plus `maxWidth` downscaling to save tokens. |
| T-12 | P2 | **Every tool asks for confirmation**, including read-only ones (snapshot, extract, console, network, find, screenshot, wait). This slows the agent down. | all `prepareInvocation` | Remove `confirmationMessages` from read-only tools. Keep them for navigate-to-new-origin, evaluate, file_upload and close. Users can still opt in through VS Code's tool approval settings. |
| T-13 | P2 | Tools ignore the `CancellationToken`, so a stopped chat request keeps waiting up to the timeout. | all | Pass an `AbortSignal` into `resolveTarget` and waits, and race long waits against `token.onCancellationRequested`. |
| T-14 | P2 | `explorer_install` is a no-op. | InstallBrowser | Either implement it (`npx playwright install chromium` in a task, or check that the `chrome` channel exists and give guidance) or remove it. |
| T-15 | P3 | `NetworkRequests` and `ConsoleMessages` have no filtering. | | Add `filter` (substring/regex), `resourceType`, `status>=`, `since` (cursor) and `limit`. Return the newest first. |
| T-16 | P3 | Large outputs (extract, scrape, snapshot) can blow the context window. | | Add a shared `maxChars` with smart truncation plus a "truncated; use selector=… or page=…" hint. Optionally save the full output to `.webcure/artifacts/<id>.txt` and return the path. |

### 2.5 Recorder (step-recorder.ts, element-rules-engine.ts, script-generator.ts)

| ID | Pri | Bug | Where | Fix |
|---|---|---|---|---|
| R-1 | P0 | **Stop Recording does not work until the browser is closed after a file upload.** This is the issue seen earlier. Causes: (a) the `filechooser` handler `await`s `showInputBox` without a timeout, and the dialog stays pending while `stepQueue` waits; (b) `page.on('filechooser')` and `page.on('close')` listeners are **never removed**, so after stopping, the file chooser is still intercepted and `isRecordingSteps === false` returns without `setFiles`, which leaves the native dialog stuck; (c) every start adds another `close` listener, so a second session double-stops. | `step-recorder.ts:~470-560`, `:575-590` | Keep handler references and `page.off(...)` them in `stopStepRecorder`. After stop, the chooser should fall through, which means removing the listener so Playwright stops intercepting. Use a cancellable `showInputBox` (CancellationTokenSource that stop cancels). Make stop not await `stepQueue` indefinitely (`Promise.race` with 3s). Add an `isStopping` guard against double-stop. |
| R-2 | P1 | The log prints "Steps are being recorded to: undefined" in python/helium modes, because `currentMarkdownPath` is only set in markdown modes. | `step-recorder.ts:~567` | Print the target script path instead (or "Python script will be written on stop to <path>"). |
| R-3 | P1 | **The Playwright generator's step-description regex is double-escaped.** It uses `/^Step \\d+:\\s*/` inside a TS regex literal, so it never matches. Generated Python ends up with `_record_step(1, 'Step 1: Navigate …')` (see `WebCure_Steps_2026-05-31_17-34-07/test_recording.py:306`). The Helium generator has the correct regex. | `step-recorder.ts:1471` (`generateStepsPythonScript`) | Change it to `/^Step \d+:\s*/`. Add a unit test. |
| R-4 | P1 | `pyDesc` escaping only handles `'`. A backslash or newline in a description produces invalid Python. | `generateStepsPythonScript`, Helium equivalent | Use the existing `pyStr()` (which handles `\\`, `"`, `\n`, `\r`, `\t`) for descriptions too. |
| R-5 | P1 | **`assert_element_not_visible` can never fail.** If waiting for hidden fails on every locator, `last_err` is set and the function `return`s (passes). | `PYTHON_HELPERS` (~1046) | Fail when any locator resolves to a visible element after the timeout. Pass only when all locators are hidden or absent. Mirror the fix in the Helium helpers. |
| R-6 | P1 | The recorder only attaches to the page that was active at start. New tabs and popups opened during recording are not recorded. | `startStepRecorder` | Attach at **context** level: `context.exposeBinding` + `context.addInitScript` + `context.on('page')`. Record `switch_tab`/`popup` steps, and use `with page.expect_popup()` in the generated scripts. |
| R-7 | P2 | The assertion `attribute` prefill treats any non-css strategy as xpath (`id`, `testId`, `aria`, `text` all break). | `processAssertionClick` (~1395) | Use a shared TS `resolveRecordedLocator(page, loc)` that mirrors the Python `_resolve_locator`. |
| R-8 | P2 | The `id` strategy builds `#${value}` without escaping, in both TS and the generated Python (`page.locator(f"#{value}")`). MUI/React ids like `:r1:` break it. | rules engine, `PYTHON_HELPERS` `_resolve_locator` | Generate `[id="…"]`, or `CSS.escape` in the browser and escape in Python. |
| R-9 | P2 | Icon-only buttons record empty names, and the root container filter is hard-coded (status_09 known limitations). | `element-rules-engine.ts` | Fall back to `title`, `aria-describedby`, SVG `<title>`, `data-icon`/class-name tokens (e.g. `fa-trash` → "trash"), and tooltip text. Make the root filter configurable (`webcure.recorder.ignoreSelectors`). |
| R-10 | P2 | The generated Playwright scripts always use `p.chromium.launch(headless=False)` with a fresh profile, so they cannot replay against SSO-protected Saviynt. | `generateStepsPythonScript:1448`, Helium `:2080` | Emit a config header: `BASE_URL`, `HEADLESS` (env), `STORAGE_STATE` (if N-4 saved a session, `browser.new_context(storage_state=...)`), and the channel (`chrome`). |
| R-11 | P2 | `page.wait_for_load_state("networkidle")` after every navigate is flaky on apps that keep polling (Saviynt). | `stepToPythonLines:712` | Use `"load"` plus the self-healing waits, with networkidle opt-in. |
| R-12 | P2 | `script-generator.ts` (the legacy API-script recorder) has a `pyStr` that does not escape newlines, skips many commands, and needs the API server running. | `script-generator.ts` | Deprecate legacy "API script recording" in favor of the step recorder plus the new agent trace (N-14). Fix `pyStr` to reuse the step-recorder version until it is removed. |
| R-13 | P3 | `PYTHON_HELPERS` and `HELIUM_HELPERS` are large embedded strings (≈300 and ≈400 lines) that are hard to lint or test. | `step-recorder.ts:838`, `:~1700` | Move them to `resources/python/webcure_helpers.py` and `helium_helpers.py`, read at runtime. Lint them with `ruff`/`pyflakes` in CI. Optionally emit `from webcure_helpers import *` with the file copied next to the script (setting `inlineHelpers`). |
| R-14 | P3 | The recorder module is a 2134-line file with module-level mutable state. | `step-recorder.ts` | Split it into `recorder/session.ts` (state + lifecycle), `recorder/wiring.js` (browser script, real file), `generators/playwright.ts`, `generators/helium.ts`, `generators/markdown.ts`, and `assertions.ts`. |

---

## 3. Architecture refactor (enables most of the above)

| ID | Pri | Item |
|---|---|---|
| A-1 | P1 | **Single tool registry** (`src/tools/registry.ts`). Each entry holds `{ lmName, cliName, aliases, schema, readOnly, destructive, handler }`. LM registration, the bridge's `BRIDGE_TO_TOOL`, the API server's map, `runScript`, the CLI HELP and the README parity table are all **generated from it**. The three hand-maintained maps disappear. |
| A-2 | P1 | **Unified target schema + `resolveTarget()`** shared by all tools. Schema: `{ ref?, selector?, text?, role?+name?, label?, placeholder?, testId?, exact?, nth?, frame?, below?, above?, toRightOf?, toLeftOf?, near?, within? }`. It returns a Playwright `Locator`. Errors are typed (`NOT_FOUND`, `AMBIGUOUS` with candidates, `NOT_VISIBLE`) and include a hint with the top three candidates and their refs. |
| A-3 | P1 | **Structured results**: `ToolResult = { ok, text, data?, error?: {code, message, hint?}, artifacts?: string[], pageState?: {url, title} }`. LM tools render `text` plus an optional `includeSnapshot` diff. The bridge and API return JSON, and the CLI maps it to exit codes. |
| A-4 | P2 | Split `tools.ts` (2360 lines) into `src/tools/<area>/*.ts`: navigation, interaction, forms, wait, inspect, scrape, network, session, record. |
| A-5 | P2 | **Site profiles** (`src/profiles/saviynt.ts`, `generic.ts`) hold site-specific heuristics (menu classes, grid selectors, loading-spinner selectors to wait on, login detection). They are auto-selected by URL pattern or `webcure.profiles` setting, and they power the Saviynt helper tools (N-15). |
| A-6 | P2 | Add `webcure.*` configuration and context keys for browser, recorder, bridge, API, downloads and evaluate (see M-6, M-7, S-2, S-3, E-7). |
| A-7 | P3 | Log to a dedicated output channel `WebCure`, with levels and a `webcure.logLevel` setting. |

---

## 4. New Language Model tools

All new tools go through the registry (A-1), so each gets a matching CLI command automatically. The proposed naming keeps the `explorer_` prefix for compatibility.

| ID | Pri | LM tool | CLI command | Purpose |
|---|---|---|---|---|
| N-1 | P1 | `explorer_get` | `get what=text\|value\|attribute\|state\|count\|bbox ...target` | Read element facts without a full snapshot: inner text, input value, attribute, visible/enabled/checked, count. Cheaper than snapshot+extract. |
| N-2 | P1 | `explorer_assert` | `assert type=visible\|hidden\|text\|value\|checked\|enabled\|count\|attribute\|url\|title\|pageText ...` | Lets the agent *verify* outcomes. Returns `ok:false` with expected vs actual. It reuses the recorder's assertion semantics, and when a recording is active the assertion is also appended as a step (B-16). |
| N-3 | P1 | `explorer_scroll` | `scroll direction= amount= \| target=` | Scroll the page or a container, or scroll an element into view. Saviynt grids use inner scroll containers. Replaces the bridge-only scrollUp/Down/Left/Right. |
| N-4 | P1 | `explorer_session` | `session action=save\|load\|list\|clear name=` | Save/load `storageState` (cookies + localStorage) under `.webcure/sessions/<name>.json`, which is gitignored. This avoids repeated Saviynt SSO logins. Pair it with a setting `webcure.browser.userDataDir` for a **persistent profile** (`launchPersistentContext`). |
| N-5 | P1 | `explorer_downloads` | `downloads action=list\|wait\|get` | Wait for a download triggered by an action (exports/reports), and return its path, size and suggested name. Optional `trigger` target. |
| N-6 | P1 | `explorer_network_request` | `networkRequest id=\|urlMatch=` | Details for one request: headers, status, timing, and the **response body** (JSON pretty-printed, truncated). Saviynt REST responses are often easier to read than the DOM. |
| N-7 | P1 | `explorer_extract_table` | `extractTable target= pages= format=json\|csv\|markdown` | Robust table/grid extraction (`<table>`, `role=grid`, MUI/AG-Grid div rows). Handles header detection, virtualized scroll, and **pagination** (click "next" until N pages or the end). Can save CSV to artifacts. |
| N-8 | P1 | `explorer_wait_for_response` | `waitForResponse urlMatch= method= status= timeout=` | Wait for an XHR to finish, a more reliable sync point than fixed sleeps on Saviynt. Can be folded into `explorer_wait_for` (T-5). |
| N-9 | P2 | `explorer_frames` | `frames` | List frames (name, url, parent) so the agent can target `frame=` (T-7). |
| N-10 | P2 | `explorer_navigate` additions | `goForward`, `reload` | Add `action: goto\|back\|forward\|reload` to the existing navigate tool. Fold `navigate_back` in as an alias. |
| N-11 | P2 | `explorer_page_info` | `getPageInfo` (exists) | Return URL, title, ready state, tab count, dialogs pending, downloads in progress and recording state, **without** launching a browser. |
| N-12 | P2 | `explorer_highlight` | `highlight` (fixed, B-11) | Visually flash an element so the user can see what the agent targets. Useful during pair work. |
| N-13 | P2 | `explorer_record` | `record action=start\|stop\|status\|sleep mode= name=` | Lets the agent start or stop the step recorder (for example "record me doing X, then generate the test"). Today this is only possible from the VS Code UI. |
| N-14 | P2 | `explorer_trace` | `trace action=start\|stop\|export format=python\|helium\|markdown` | Records the **agent's own** tool calls (from all entry points, see E-3) as replayable steps. It reuses the step-recorder generators, so an agent exploration becomes a regression script. Replaces legacy action-log/script-generator (R-12). |
| N-15 | P2 | `saviynt_*` helper tools (behind the Saviynt profile, A-5) | `saviynt ...` | High-level, robust operations that are repeated constantly: `saviynt_open_menu path="Admin > Identity Repository > Users"`, `saviynt_search grid="Users" query=`, `saviynt_open_record`, `saviynt_wait_idle` (waits for Saviynt spinners/overlays), `saviynt_request_status id=`. Each one cuts dozens of low-level calls and tokens. |
| N-16 | P2 | `explorer_pdf` | `pdf path=` | Save the page as PDF (headless Chromium only, otherwise print-to-PDF via CDP). Useful for evidence and audit. |
| N-17 | P3 | `explorer_mouse` | `mouse action=move\|click\|down\|up\|wheel x= y=` | Coordinate fallback for canvases and charts, when nothing addressable exists. |
| N-18 | P3 | `explorer_emulate` | `emulate media= colorScheme= geolocation= locale= timezone= offline=` | Environment emulation for testing. |
| N-19 | P3 | `explorer_storage` | `cookies`, `storage` | Read, set or clear cookies and localStorage/sessionStorage entries (debugging auth issues). |
| N-20 | P3 | `explorer_batch` | `batch steps=@file.json` | Run a list of actions server-side in one call, stopping on the first failure. Fewer round-trips and tokens for known flows. |

**Manifest improvements for LM tools (package.json):**
- Add a `languageModelToolSets` contribution, `webcure`, grouping all tools so users can enable or disable them as one set. Optionally add sub-sets: `webcure-read` (read-only) and `webcure-saviynt`.
- Rewrite `modelDescription`s. Say *when* to use each tool versus the alternatives (e.g. "prefer `explorer_get` over `explorer_snapshot` for a single value"), what the output looks like, and the common pitfalls. The current descriptions are one-liners.
- Every element-targeting tool uses the same target schema (A-2), and the same field descriptions are generated from one place.
- Add an `includeSnapshot` boolean (default `false`) on mutating tools that returns a compact snapshot diff after the action. This saves a round-trip.
- Add tags (`browser`, `web`, `saviynt`) so tool search finds them.

---

## 5. CLI ↔ LM tool parity matrix (target state)

Today's gaps are marked ❌. After A-1, both columns are generated from the registry.

| Capability | LM tool today | CLI today | Target |
|---|---|---|---|
| Navigate / back | ✅ / ✅ | ✅ / ❌ (not in HELP) | both |
| Forward / reload | ❌ | ✅ (bridge-only) | both via `navigate action=` |
| Click / double / right | ✅ (flags) | ✅ / text-only / text-only | both, unified target |
| Type / fill form / type from file | ✅ ✅ ✅ | ✅ / ❌ (array arg broken) / ✅ | both |
| Select / hover / drag / press key | ✅ | ✅ / ✅ / ❌ HELP / ✅ | both |
| Snapshot / find / interact | ✅ | ✅ | both, `aria-ref` refs |
| Wait for (text/element) | ✅ (2 tools) | ✅ | single tool |
| Screenshot | path only | path only | image part + path |
| Extract / scrape page / scrape menu | ✅ | ✅ | both, frame-aware |
| Console / network | ✅ | ✅ | + filters, + request detail |
| Tabs / resize / close / dialogs | ✅ | ❌ HELP | both |
| File upload | ✅ | ✅ (paths string bug) | both, `trigger` |
| Evaluate | ✅ | ✅ | both, gated by setting |
| Scroll | ❌ | ✅ | both |
| Highlight | ❌ | ✅ (buggy) | both |
| Page info | ❌ | ✅ (launches browser) | both, no launch |
| Assertions | ❌ | ❌ | both (N-2) |
| Recorder control | ❌ | ❌ | both (N-13) |
| Sessions / downloads / frames / tables / responses | ❌ | ❌ | both (N-4..N-9) |

---

## 6. Python client (`python/webcure`)

| ID | Pri | Item |
|---|---|---|
| P-1 | P0 | Send the API token (S-1): read `WEBCURE_TOKEN` or `<cwd>/.webcure/api-token`. |
| P-2 | P1 | **Broken wrappers.** `launch_browser`, `scroll_up/down/left/right`, `refresh`, `go_forward` and `switch_window` call tool names (`launchBrowser`, `scrollDown`, `refresh`, `goForward`, `switchWindow`) that **are not in the API server's tool map** (`apiServer.ts:18-60`), so they always fail with an unknown-tool error. `launch_browser`'s `headless` and `browser` arguments are also ignored. After A-1, generate `__init__.py` wrappers from the registry, or add a parity unit test that fails on unknown tool names. |
| P-3 | P1 | Raise on `ok:false` structured errors with code and hint. Use per-call `timeout` (currently fixed at 60s). |
| P-4 | P2 | Add a **bridge transport** (file protocol v2) as an alternative to HTTP, so scripts work without enabling the API server. Choose with `WebCure(transport="bridge"\|"http")`. |
| P-5 | P2 | `_is_selector()` treats any text containing `:`, `>` or `[` as CSS (e.g. "Status: Active" or "Save >"). Prefer explicit prefixes (`css=`, `xpath=`, `text=`) and fall back to the heuristic only when there is no prefix. |
| P-6 | P3 | Add `pyproject.toml` (installable `pip install -e python/`), type hints check (`mypy`), and Python 3.9 compatibility (the `X \| None` syntax currently needs 3.10). |

---

## 7. Dependencies, manifest and packaging

| ID | Pri | Item |
|---|---|---|
| D-1 | P1 | `playwright-core`: package.json declares `^1.47.2`, 1.58.2 is installed, and 1.66.0 is the latest. Bump it and **pin the exact version** (`_snapshotForAI` is private, see T-6). Add a smoke test that fails on API drift. Remove the unused `playwright` devDependency if only `-core` is used. |
| D-2 | P1 | VS Code engine: `^1.95.0` today. Raise it to a version with stable `LanguageModelDataPart` image results and `languageModelToolSets` (check against the installed VS Code; @types/vscode 1.150 is available). Align `@types/vscode` with the engine floor, not the latest version. |
| D-3 | P2 | Change activation from `onStartupFinished` to `onLanguageModelTool:*` (implicit), commands and `workspaceContains:.webcure`. This keeps startup cost low while preserving bridge auto-start (setting `webcure.bridge.autoStart`). |
| D-4 | P2 | Bundle with esbuild into a single `out/extension.js` and mark `playwright-core` as external. Add a `.vscodeignore` review: the vsix is currently 3.3MB and includes source maps, tests and status docs. Keep `cli-template.js` and the python helpers as assets. |
| D-5 | P2 | Version bump to 1.1.0 and add a `CHANGELOG.md`. Note the breaking change in the CLI exit codes (B-5), and the new token requirement for the API (S-1). |
| D-6 | P3 | Rename the legacy "webexplorer" identifiers (temp prefixes, env var, any `explorer` command ids that aren't LM tool names) to `webcure`. Keep LM tool names unchanged so existing prompts and agent instructions keep working. |

---

## 8. Testing and CI

| ID | Pri | Item |
|---|---|---|
| Q-1 | P1 | Add `tests/unit/element-rules-engine.test.ts` (1055 lines, currently not run) to `test:unit`. Switch the whole unit suite to one runner (`tsx --test` or `vitest`) instead of the `tsc && node && rm && tsx` chain. |
| Q-2 | P1 | Regression tests for the bugs in this plan: R-3 regex, R-4 escaping, R-5 not-visible helper (run the generated Python against a fixture page), S-2 password masking, B-7 CLI arg parsing, B-1/B-2 bridge atomicity and concurrency (spawn two CLIs simultaneously). |
| Q-3 | P1 | **Playwright integration tests** without VS Code. Run the tool handlers through the registry against local fixture HTML pages, served by a tiny static server, covering forms, MUI-like div grids, iframes, popups, file inputs, dialogs and a Saviynt-like menu. This works because the handlers only depend on `BrowserManager` once A-1 and A-3 land. |
| Q-4 | P2 | `@vscode/test-electron` smoke test: the extension activates, the tools are registered, and a bridge round-trip `status` succeeds. |
| Q-5 | P2 | Turn `tests/bridge-integration-tests.sh` into a Node test that uses the real `cli.js`. |
| Q-6 | P2 | GitHub Actions on macOS and Ubuntu: `npm ci`, lint (ESLint + `tsc --noEmit`), unit, integration (Chromium), `vsce package`. Upload the vsix as an artifact. |
| Q-7 | P3 | Python: `ruff` + `pytest` for `python/webcure`, plus lint of the generated scripts. |

---

## 9. Documentation

| ID | Pri | Item |
|---|---|---|
| DOC-1 | P1 | README (1057 lines): regenerate the tool and CLI reference from the registry, document the new settings, the security model (API token, evaluate gating, password masking), and the CLI exit codes and timeout flags. |
| DOC-2 | P1 | Add an **agent instructions snippet** (`docs/agent-instructions.md`, optional `.github/copilot-instructions.md` template). It covers how to use WebCure tools efficiently: snapshot → act by ref → assert, prefer `explorer_get`/`extract_table`, use `session load` before Saviynt work, and the CLI fallback when LM tools are unavailable. |
| DOC-3 | P2 | Move the `status/project_status_*.md` history into `docs/history/`, and keep a single current `STATUS.md`. |
| DOC-4 | P2 | Clean up repo artifacts: `testing/` (Okta/Django plans unrelated to WebCure), the root `webcure-1.0.0.vsix`, and the committed screenshots. Move them out or gitignore them. |

---

## 10. Phased roadmap

**Phase 1 — Safety and reliability hotfix (≈1–2 days) → v1.0.1**
- S-1, S-2, S-4, P-1
- B-1, B-2, B-5 (minimal: `ok` flag + CLI exit code), B-6, B-7, B-9
- T-1, M-1
- R-1, R-2, R-3, R-4, R-5
- E-1, E-6
- Q-1, Q-2 (for the fixed bugs)
- `cli-template.js` updated → recompile → reload, so `/Users/naveed/Developer/.webcure/cli.js` is regenerated. Add the `CLI_VERSION` constant.

**Phase 2 — Foundations (≈1 week) → v1.1.0**
- A-1 registry, A-2 `resolveTarget`, A-3 structured results
- B-4 protocol v2, B-3, B-8 (generated HELP), B-10–B-16
- E-2, E-3, E-4, E-7; M-2, M-3, M-4, M-6
- T-2–T-6, T-12, T-13
- D-1, D-2
- Q-3, Q-6

**Phase 3 — New capabilities (≈1–2 weeks) → v1.2.0**
- N-1–N-8 (get, assert, scroll, session/persistent profile, downloads, network detail, table extraction, wait for response)
- T-7 (frames) + N-9, T-8, T-9, T-11 (image screenshots), T-15, T-16
- R-6, R-10, R-11
- Manifest: toolsets, rewritten modelDescriptions, `includeSnapshot`
- DOC-1, DOC-2

**Phase 4 — Productivity and polish → v1.3.0**
- A-5 site profiles + N-15 Saviynt helpers
- N-13 record control, N-14 agent trace (retire R-12 legacy)
- N-10–N-12, N-16–N-20
- R-7–R-9, R-13, R-14; A-4, A-6, A-7
- P-2–P-6
- D-3–D-6, Q-4, Q-5, Q-7, DOC-3, DOC-4

---

## 11. Open questions for the owner

1. Is the HTTP API server still used, or only by the Python client and generated scripts? If it is rarely used, consider making the bridge transport the default for Python (P-4) and keeping the API disabled.
2. Persistent profile versus saved `storageState`: is it acceptable for WebCure to keep a dedicated Chrome profile under `~/.webcure/profile`, which avoids SSO but also persists cookies?
3. Should the `explorer_*` names stay, or should the tools move to `webcure_*` with `explorer_*` kept as aliases for one release?
4. Which Saviynt flows are the most frequent? This decides the first `saviynt_*` helpers (N-15).
5. Is Helium generation still wanted long-term, or is Playwright-Python enough? Dropping Helium would remove about 600 lines.
