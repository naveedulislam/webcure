/**
 * WebCure v1.1 — unit tests for the real (non-inlined) core modules.
 * Run: npm run test:unit   (tests/mocks/register.js maps `vscode` to a stub)
 */
import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, run } from './helpers/harness';
import { TOOL_SPECS, mapCommand, normalizeName, findToolSpec, looksLikeSelector, suggest, allCommandNames } from '../../src/bridge/command-map';
import { TOOL_META, TOOL_SETS, toPackageJsonTools } from '../../src/bridge/tool-schemas';
import { redactInput, traceToPython, traceToMarkdown, pyLocator, TraceEntry } from '../../src/core/trace';
import { filterSnapshot, countRefs } from '../../src/core/snapshot';
import { matchesPosition, describeTarget, hasTarget } from '../../src/core/targeting';
import { ToolError, toErrorInfo, truncate } from '../../src/core/errors';
import { parseMenuPath } from '../../src/tools/app-tools';
import { tableToCsv, tableToMarkdown, selectColumns, sessionFile } from '../../src/tools/session-tools';
import { generatePythonScript } from '../../src/recorder/script-generator';
import { generateStepsPythonScript } from '../../src/recorder/step-recorder';
import { formatError } from '../../src/tools/registry';

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'));

describe('tool catalogue', () => {
    it('TOOL_META and TOOL_SPECS describe exactly the same tools', () => {
        assert.deepStrictEqual(TOOL_META.map(t => t.name).sort(), TOOL_SPECS.map(s => s.lmName).sort());
    });
    it('package.json languageModelTools is in sync with tool-schemas.ts', () => {
        assert.deepStrictEqual(pkg.contributes.languageModelTools, JSON.parse(JSON.stringify(toPackageJsonTools())));
    });
    it('every required property is declared and every schema is JSON-schema friendly', () => {
        for (const t of TOOL_META) {
            for (const r of t.required ?? []) assert.ok(t.properties[r], `${t.name}: required "${r}" not in properties`);
            const json = JSON.stringify(t.properties);
            assert.ok(!json.includes('"null"'), `${t.name}: nullable types confuse some model providers`);
            assert.ok(t.modelDescription.length > 40, `${t.name}: modelDescription too short`);
        }
    });
    it('tool sets only reference known tools', () => {
        const names = new Set(TOOL_META.map(t => t.name));
        for (const s of TOOL_SETS) for (const n of s.tools) assert.ok(names.has(n), `${s.name}: unknown tool ${n}`);
    });
    it('read-only tool set contains only readOnly tools', () => {
        const read = TOOL_SETS.find(s => s.name === 'webcureRead')!;
        for (const n of read.tools) assert.ok(TOOL_SPECS.find(s => s.lmName === n)!.readOnly, `${n} is not readOnly`);
    });
    it('declares every setting read by core/settings.ts', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'core', 'settings.ts'), 'utf8');
        const keys = [...src.matchAll(/get<[^>]+>\('([\w.]+)'/g)].map(m => `webcure.${m[1]}`);
        assert.ok(keys.length >= 10);
        for (const k of keys) assert.ok(pkg.contributes.configuration.properties[k], `${k} missing from package.json`);
    });
    it('every contributed command id is unique', () => {
        const ids = pkg.contributes.commands.map((c: any) => c.command);
        assert.strictEqual(new Set(ids).size, ids.length);
    });
});

describe('command-map', () => {
    it('normalizeName ignores prefix, case and separators', () => {
        assert.strictEqual(normalizeName('explorer_take_screenshot'), 'takescreenshot');
        assert.strictEqual(normalizeName('Take-Screenshot'), 'takescreenshot');
    });
    it('findToolSpec accepts LM names, keys and aliases', () => {
        assert.strictEqual(findToolSpec('explorer_click')?.key, 'click');
        assert.strictEqual(findToolSpec('click')?.lmName, 'explorer_click');
        assert.strictEqual(findToolSpec('fill_form')?.key, 'fillForm');
    });
    it('legacy click with text target becomes a text target', () => {
        const m = mapCommand('click', { target: 'Save' });
        assert.strictEqual(m.kind, 'tool');
        if (m.kind !== 'tool') return;
        assert.strictEqual(m.spec.lmName, 'explorer_click');
        assert.strictEqual(m.input.text, 'Save');
        assert.strictEqual(m.input.target, undefined);
    });
    it('legacy click with CSS target becomes a selector', () => {
        const m = mapCommand('click', { target: 'button.primary' });
        assert.ok(m.kind === 'tool' && m.input.selector === 'button.primary');
    });
    it('typeText maps into/text to target/value', () => {
        const m = mapCommand('typeText', { text: 'alice', into: 'Username' });
        assert.ok(m.kind === 'tool');
        if (m.kind !== 'tool') return;
        assert.strictEqual(m.spec.key, 'type');
        assert.strictEqual(m.input.value, 'alice');
        assert.strictEqual(m.input.text, 'Username');
    });
    it('legacy wrappers map to the right tool actions', () => {
        const cases: [string, Record<string, unknown>, string, Record<string, unknown>][] = [
            ['refresh', {}, 'navigate', { action: 'reload' }],
            ['goForward', {}, 'navigate', { action: 'forward' }],
            ['switchWindow', { title: 'Report' }, 'tabs', { action: 'select', title: 'Report' }],
            ['scrollDown', { pixels: 200 }, 'scroll', { direction: 'down', amount: 200 }],
            ['selectOption', { comboBox: 'Country', value: 'PK' }, 'select', { values: ['PK'], text: 'Country' }],
            ['waitForText', { text: 'Loading', state: 'hidden' }, 'waitFor', { textGone: 'Loading' }],
        ];
        for (const [cmd, args, key, expect] of cases) {
            const m = mapCommand(cmd, args);
            assert.ok(m.kind === 'tool', cmd);
            if (m.kind !== 'tool') continue;
            assert.strictEqual(m.spec.key, key, cmd);
            for (const [k, v] of Object.entries(expect)) assert.deepStrictEqual(m.input[k], v, `${cmd}.${k}`);
        }
    });
    it('special and unknown commands', () => {
        assert.strictEqual(mapCommand('ping').kind, 'special');
        const u = mapCommand('clik');
        assert.ok(u.kind === 'unknown' && u.suggestions.includes('click'));
    });
    it('suggest returns close names and every name is mappable', () => {
        assert.ok(suggest('screnshot').some(s => /screenshot/i.test(s)));
        for (const n of allCommandNames()) assert.notStrictEqual(mapCommand(n).kind, 'unknown', n);
    });
    it('looksLikeSelector distinguishes text from selectors', () => {
        for (const s of ['#id', '.cls', '//div', 'div.card', 'input:checked', 'li:nth-child(2)', 'a > b', 'input[name=q]', 'css=div', 'xpath=//a'])
            assert.ok(looksLikeSelector(s), `selector: ${s}`);
        for (const s of ['Save', 'Name: foo', 'Sign in', 'Request Access', 'Next.', 'Users'])
            assert.ok(!looksLikeSelector(s), `text: ${s}`);
    });
});

describe('trace', () => {
    it('redacts secret-looking keys and password targets', () => {
        const r = redactInput('explorer_type', { label: 'Password', value: 'hunter2', apiKey: 'x' });
        assert.strictEqual(r.value, '********');
        assert.strictEqual(r.apiKey, '********');
        const f = redactInput('explorer_fill_form', { fields: [{ name: 'User', value: 'bob' }, { name: 'PIN', value: '1234' }] }) as any;
        assert.strictEqual(f.fields[0].value, 'bob');
        assert.strictEqual(f.fields[1].value, '********');
    });
    it('does not over-redact words that merely contain "pin" or "pass"', () => {
        assert.strictEqual(redactInput('explorer_type', { label: 'Shipping address', value: '1 Main St' }).value, '1 Main St');
        assert.strictEqual(redactInput('explorer_type', { label: 'Bypass reason', value: 'urgent' }).value, 'urgent');
        assert.strictEqual(redactInput('explorer_type', { selector: '#pwd', value: 's3cret' }).value, '********');
    });
    it('pyLocator prefers stable locators and skips refs', () => {
        assert.strictEqual(pyLocator({ role: 'button', name: 'Save' }), 'page.get_by_role("button", name="Save").first');
        assert.strictEqual(pyLocator({ ref: 'e3' }), undefined);
        assert.strictEqual(pyLocator({ text: 'Go', nth: 2 }), 'page.get_by_text("Go").nth(2)');
    });
    it('traceToPython emits runnable steps and TODOs', () => {
        const base = { time: '', durationMs: 1, summary: '' };
        const entries: TraceEntry[] = [
            { ...base, seq: 1, tool: 'explorer_navigate', input: { url: 'https://x.test' }, ok: true },
            { ...base, seq: 2, tool: 'explorer_click', input: { role: 'button', name: 'Go' }, ok: true },
            { ...base, seq: 3, tool: 'explorer_type', input: { label: 'Password', value: '********' }, ok: true },
            { ...base, seq: 4, tool: 'explorer_click', input: { ref: 'e5' }, ok: true },
            { ...base, seq: 5, tool: 'explorer_click', input: { text: 'Fail' }, ok: false, error: 'x' },
        ] as any;
        const py = traceToPython(entries);
        assert.ok(py.includes('page.goto("https://x.test")'));
        assert.ok(py.includes('page.get_by_role("button", name="Go").first.click()'));
        assert.ok(py.includes('os.environ.get("WEBCURE_SECRET", "")'));
        assert.ok(py.includes('# TODO step 4'));
        assert.ok(!py.includes('"Fail"'));
        assert.ok(traceToMarkdown(entries).includes('| 2 | explorer_click |'));
    });
});

describe('snapshot / targeting / errors', () => {
    const yaml = [
        '- banner:',
        '  - link "Home" [ref=e1]',
        '- main:',
        '  - heading "Users" [level=1]',
        '  - dialog "Edit user":',
        '    - textbox "Name" [ref=e7]',
        '    - generic:',
        '      - button "Save" [ref=e8]',
        '  - paragraph: Some text',
    ].join('\n');
    it('filterSnapshot within= keeps only the matching subtree', () => {
        const out = filterSnapshot(yaml, { within: 'edit user' });
        assert.ok(out.startsWith('- dialog "Edit user"'));
        assert.ok(out.includes('button "Save"') && !out.includes('Home'));
    });
    it('filterSnapshot interactiveOnly drops prose', () => {
        const out = filterSnapshot(yaml, { interactiveOnly: true });
        assert.ok(out.includes('textbox "Name"') && !out.includes('paragraph'));
    });
    it('filterSnapshot maxDepth and countRefs', () => {
        assert.ok(!filterSnapshot(yaml, { maxDepth: 1 }).includes('textbox'));
        assert.strictEqual(countRefs(yaml), 3);
    });
    it('matchesPosition honours directions', () => {
        const anchor = { x: 100, y: 100, width: 80, height: 20 };
        assert.ok(matchesPosition({ x: 200, y: 100, width: 50, height: 20 }, anchor, { toRightOf: 'L' }).ok);
        assert.ok(!matchesPosition({ x: 0, y: 100, width: 50, height: 20 }, anchor, { toRightOf: 'L' }).ok);
        assert.ok(matchesPosition({ x: 100, y: 160, width: 80, height: 20 }, anchor, { below: 'L' }).ok);
        assert.ok(!matchesPosition({ x: 100, y: 20, width: 80, height: 20 }, anchor, { below: 'L' }).ok);
    });
    it('describeTarget / hasTarget', () => {
        assert.ok(hasTarget({ role: 'button' }) && !hasTarget({}));
        assert.ok(/Save/.test(describeTarget({ role: 'button', name: 'Save' })));
    });
    it('toErrorInfo classifies Playwright errors', () => {
        assert.strictEqual(toErrorInfo(new ToolError('NOT_FOUND', 'x')).code, 'NOT_FOUND');
        assert.strictEqual(toErrorInfo(new Error('Timeout 5000ms exceeded.')).code, 'TIMEOUT');
        assert.ok(formatError({ code: 'NOT_FOUND', message: 'm', hint: 'h' }).includes('h'));
    });
    it('truncate adds a hint only when needed', () => {
        assert.strictEqual(truncate('abc', 10), 'abc');
        const t = truncate('x'.repeat(100), 10, 'narrow it');
        assert.ok(t.length < 100 && t.includes('narrow it'));
    });
});

describe('app / session helpers', () => {
    it('parseMenuPath splits on > › » and spaced slashes only', () => {
        assert.deepStrictEqual(parseMenuPath('Admin > Users ›Roles'), ['Admin', 'Users', 'Roles']);
        assert.deepStrictEqual(parseMenuPath('Admin / Identity Repository'), ['Admin', 'Identity Repository']);
        assert.deepStrictEqual(parseMenuPath('Data > Import/Export'), ['Data', 'Import/Export']);
        assert.deepStrictEqual(parseMenuPath(['A ', '', 'B']), ['A', 'B']);
    });
    const table = { headers: ['Name', 'Note'], rows: [['a,b', 'x|y'], ['c', 'line\nbreak']], totalRows: 2, source: 'table' };
    it('tableToCsv quotes when needed', () => {
        assert.strictEqual(tableToCsv(table), 'Name,Note\n"a,b",x|y\nc,"line\nbreak"\n');
    });
    it('tableToMarkdown escapes pipes and newlines', () => {
        const md = tableToMarkdown(table);
        assert.ok(md.includes('x\\|y') && md.includes('line break'));
    });
    it('selectColumns picks case-insensitively', () => {
        assert.deepStrictEqual(selectColumns(table, ['note']).headers, ['Note']);
    });
    it('sessionFile rejects path traversal', () => {
        assert.throws(() => sessionFile('../evil'), /Invalid session name/);
        assert.ok(sessionFile('saviynt-prod').endsWith(path.join('sessions', 'saviynt-prod.json')));
    });
});

describe('script generators', () => {
    const act = (command: string, args: Record<string, unknown>) => ({ timestamp: 0, command, args, source: 'agent' as const, approved: true });
    it('legacy generator maps new tool names', () => {
        const py = generatePythonScript([
            act('type', { label: 'Username', value: 'bob' }),
            act('select', { selector: '#c', values: ['PK'] }),
            act('scroll', { direction: 'up', amount: 300 }),
            act('openMenu', { path: 'Admin > Users' }),
            act('pressKey', { key: 'Enter', role: 'textbox', name: 'Search' }),
        ]);
        assert.ok(py.includes('type_text("bob", into="label=Username")'), py);
        assert.ok(py.includes('select_option("#c", "PK")'), py);
        assert.ok(py.includes('scroll_up('), py);
        assert.ok(py.includes('open_menu('), py);
        assert.ok(/press_key\("Enter", target=/.test(py), py);
    });
    it('legacy generator keeps typed secrets out of the script', () => {
        const py = generatePythonScript([
            act('typeText', { text: 'admin', into: '#uid' }),
            act('typeText', { text: 'hunter2', into: '#passw' }),
            act('type', { label: 'API Token', value: 'tok-123' }),
        ]);
        assert.ok(!py.includes('hunter2') && !py.includes('tok-123'), py);
        assert.ok(py.includes('type_text("admin", into="#uid")'), py);
        assert.ok(py.includes('_secret("WEBCURE_SECRET_1"') && py.includes('_secret("WEBCURE_SECRET_2"'), py);
        assert.ok(py.includes('import getpass'), py);
    });
    it('step recorder never writes sensitive values into scripts', () => {
        const py = generateStepsPythonScript([
            { type: 'type', value: null, sensitive: true, label: 'Password', locators: [{ strategy: 'id', value: 'pw', confidence: 0.9 }] },
        ]);
        assert.ok(py.includes('_secret("WEBCURE_SECRET_1"'));
        assert.ok(py.includes('getpass.getpass'));
    });
});

void run();
