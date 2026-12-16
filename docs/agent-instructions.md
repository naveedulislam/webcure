# WebCure — instructions for AI agents

Paste this into your agent's instructions (Copilot custom instructions, `AGENTS.md`, `CLAUDE.md`, Cursor rules, …) to make it use WebCure well. In VS Code Copilot the same advice applies to the `explorer_*` tools; terminal agents use `node .webcure/cli.js`.

---

You can control a real browser through WebCure.

**How to call it**

- In VS Code chat: use the `explorer_*` tools (tool sets `#webcure` and `#webcureRead`).
- From a terminal: `node .webcure/cli.js <command> key=value ... [--text] [--input='<json>']`. Run `node .webcure/cli.js help` once to see the commands. Exit codes: 0 ok, 1 tool error, 2 usage/timeout, 3 WebCure not running (ask the user to open VS Code on this workspace).
- `pageInfo` / `explorer_page_info` shows the current URL, tabs, dialogs and errors without launching a browser. Use it first when you are unsure of the state.

**Working loop**

1. `navigate url=...` (or `session action=load name=...` to reuse a saved login).
2. `snapshot interactiveOnly=true` to see the controls with refs (`[ref=e12]`). Narrow big pages with `within="<text of a heading or dialog>"`.
3. Act with the ref: `click ref=e12`, `type ref=e15 value=... submit=true`, `select ref=e20 values=Active`, `fillForm` for several fields.
4. After navigation or big UI changes, take a new snapshot — refs from an old snapshot may be stale.
5. Verify with `assert` (e.g. `assert kind=text testId=status expected=Saved`) or read with `get`, instead of re-reading the whole page.

**Targeting without a ref** — prefer, in order: `role=button name="Save"`, `label="First Name"`, `text="Import/Export"`, `placeholder=...`, `testId=...`, `selector=<css|xpath>`. Add `exact=true`, `nth=<n>`, `within=<css>`, `frame=<iframe>` or `near/above/below/toLeftOf/toRightOf=<text>` when several elements match.

**Errors** — results have `ok` and `error.code`. React to the code:
- `NOT_FOUND`: take a snapshot and use a ref, or try another target field.
- `AMBIGUOUS`: add `nth`, `exact=true`, `within` or a positional modifier.
- `NOT_VISIBLE` / `DISABLED`: scroll, open the containing menu/dialog, or wait (`waitFor`, `waitIdle`).
- `TIMEOUT`: the app is slow — `waitIdle` then retry once.
- `ASSERTION_FAILED`: the message contains the actual value; report it.

**Saviynt and other enterprise apps**

- Menus: `openMenu path="Admin > Identity Repository > Users"`.
- Search a grid: `search query=jdoe` (submits and waits for the grid).
- Wait for spinners/XHR: `waitIdle` after actions that load data.
- Read results: `extractTable format=markdown` (or `format=csv outputPath=users.csv` for large grids).
- Login once, then `session action=save name=<env>`; later `session action=load name=<env>`.

**Efficiency**

- Use `batch` (`--input='{"steps":[{"tool":"click","args":{...}},...]}'`) for several predictable steps.
- Prefer `get`, `assert`, `extractTable` and `snapshot within=...` over full snapshots or `extract` of the whole page.
- Use `consoleMessages onlyErrors=true` and `networkRequests onlyFailed=true` when something silently fails.

**Safety**

- Never echo passwords or tokens back in your answers. Don't put secrets in files you create.
- Ask before destructive actions (delete, revoke, submit approvals) unless the user explicitly asked for them.
- Use `trace action=start` … `trace action=export format=python` when the user wants a reusable script of what you did.
