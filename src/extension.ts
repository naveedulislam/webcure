/**
 * WebCure -- browser automation for AI agents.
 *
 * Entry points (all share one tool registry, see tools/registry.ts):
 *   - Language Model tools (Copilot agent mode)
 *   - File bridge + .webcure/cli.js (any agent with a terminal)
 *   - Local HTTP API (Python client)
 *   - Command palette (step recorder, script runner, test commands)
 */

import * as vscode from 'vscode';
import * as fs from 'fs';
import { BrowserManager } from './browserManager';
import { ApiServer } from './apiServer';
import { startBridge, stopBridge } from './bridge/file-bridge';
import { registerLanguageModelTools, setRegistryLogger, dispatch, DispatchResult } from './tools/registry';
import { TOOL_SPECS } from './bridge/command-map';
import { startRecording, stopRecording, isRecording, initRecorder } from './recorder/action-log';
import { generatePythonScript } from './recorder/script-generator';
import {
	startStepRecorder, stopStepRecorder, setStepRecorderOutputChannel, RecordingMode, RecordingOptions,
	insertSleepStep, isStepRecording, activateAssertionMode, assertPageTitle, assertPageUrl, assertPageSnapshot,
} from './recorder/step-recorder';
import { Trace } from './core/trace';

let outputChannel: vscode.OutputChannel;

// ---------------------------------------------------------------------------
// Context keys (E-7) and status bar
// ---------------------------------------------------------------------------

const contextState = { recording: false, stepRecording: false, browserOpen: false, tracing: false };
let statusItem: vscode.StatusBarItem | undefined;

function refreshContext(force = false) {
	const next = { recording: isStepRecording() || isRecording(), stepRecording: isStepRecording(), browserOpen: BrowserManager.isRunning(), tracing: Trace.status().active };
	if (force || next.recording !== contextState.recording) void vscode.commands.executeCommand('setContext', 'webcure.recording', next.recording);
	if (force || next.stepRecording !== contextState.stepRecording) void vscode.commands.executeCommand('setContext', 'webcure.stepRecording', next.stepRecording);
	if (force || next.browserOpen !== contextState.browserOpen) void vscode.commands.executeCommand('setContext', 'webcure.browserOpen', next.browserOpen);
	Object.assign(contextState, next);
	if (statusItem) {
		if (next.recording) {
			statusItem.text = '$(record) WebCure: recording';
			statusItem.tooltip = 'WebCure is recording. Click to stop.';
			statusItem.command = 'webcure.stopRecording';
			statusItem.show();
		} else if (next.tracing) {
			statusItem.text = '$(debug-console) WebCure: tracing';
			statusItem.tooltip = 'WebCure is tracing agent tool calls (explorer_trace).';
			statusItem.command = undefined;
			statusItem.show();
		} else if (next.browserOpen) {
			statusItem.text = '$(globe) WebCure';
			statusItem.tooltip = 'WebCure browser is open';
			statusItem.command = 'webcure.testMenu';
			statusItem.show();
		} else {
			statusItem.hide();
		}
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function banner(title: string, input?: unknown) {
	outputChannel.show(true);
	outputChannel.appendLine(`\n${'='.repeat(60)}`);
	outputChannel.appendLine(`🔧 ${title}`);
	if (input !== undefined) outputChannel.appendLine(`📥 Input: ${JSON.stringify(input, null, 2)}`);
	outputChannel.appendLine('─'.repeat(60));
}

/** Runs a tool from a command-palette test command and shows the result. */
async function runForTest(command: string, input: Record<string, unknown>): Promise<DispatchResult> {
	banner(`Testing: ${command}`, input);
	const r = await dispatch(command, input, { source: 'user' });
	outputChannel.appendLine(r.ok ? '📤 Result:' : '❌ Error:');
	outputChannel.appendLine(r.text || '(no output)');
	outputChannel.appendLine(`${'='.repeat(60)}\n`);
	if (r.ok) vscode.window.showInformationMessage(`${command} completed - see Output panel`);
	else vscode.window.showErrorMessage(`${command} failed: ${r.error?.message ?? r.text}`);
	refreshContext();
	return r;
}

async function startApi(apiServer: ApiServer, notify: boolean) {
	const cfg = vscode.workspace.getConfiguration('webcure');
	const port = cfg.get<number>('api.port', 5678);
	const host = cfg.get<string>('api.host', '127.0.0.1');
	try {
		const actualPort = await apiServer.start(port, host);
		if (actualPort !== port) {
			vscode.window.showInformationMessage(`WebCure API Server: port ${port} was busy, started on ${host}:${actualPort}`);
		} else if (notify) {
			vscode.window.showInformationMessage(`WebCure API Server started on ${host}:${actualPort}`);
		}
		return actualPort;
	} catch (err: any) {
		const choice = await vscode.window.showErrorMessage(`WebCure API Server failed to start: ${err.message}`, 'Change port');
		if (choice) void vscode.commands.executeCommand('workbench.action.openSettings', 'webcure.api.port');
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// Script runner (JSON step files)
// ---------------------------------------------------------------------------

interface ScriptStep {
	tool?: string; command?: string; params?: Record<string, unknown>; args?: Record<string, unknown>;
	description?: string; retries?: number; retryDelay?: number; stopOnError?: boolean;
	captureRef?: string; captureValue?: string; capturePattern?: string;
}

async function runScriptFile(filePath: string) {
	const fileUri = vscode.Uri.file(filePath.trim());
	const script = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(fileUri)).toString('utf8'));
	const steps: ScriptStep[] = Array.isArray(script) ? script : script.steps;
	if (!Array.isArray(steps)) throw new Error('Script must have a "steps" array');
	const scriptRetries = script.retries ?? 0;
	const scriptRetryDelay = script.retryDelay ?? 1000;

	outputChannel.show(true);
	outputChannel.appendLine(`\n${'═'.repeat(70)}`);
	outputChannel.appendLine(`🚀 RUNNING SCRIPT: ${script.name || 'Unnamed Script'}`);
	outputChannel.appendLine(`📁 File: ${fileUri.fsPath}`);
	outputChannel.appendLine(`📋 Steps: ${steps.length}`);
	outputChannel.appendLine(`${'═'.repeat(70)}\n`);

	const variables = new Map<string, string>(Object.entries(script.variables || {}).map(([k, v]) => [k, String(v)]));
	const substitute = (obj: any): any => {
		if (typeof obj === 'string') return obj.replace(/\$\{(\w+)\}/g, (m: string, name: string) => variables.get(name) ?? process.env[name] ?? m);
		if (Array.isArray(obj)) return obj.map(substitute);
		if (obj && typeof obj === 'object') return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, substitute(v)]));
		return obj;
	};

	let passed = 0, failed = 0, totalRetries = 0, n = 0;
	for (const step of steps) {
		n++;
		const name = String(step.tool ?? step.command ?? '');
		const params = substitute(step.params ?? step.args ?? {});
		const retries = step.retries ?? scriptRetries;
		const retryDelay = step.retryDelay ?? scriptRetryDelay;
		outputChannel.appendLine('─'.repeat(60));
		outputChannel.appendLine(`📍 Step ${n}/${steps.length}: ${name}`);
		if (step.description) outputChannel.appendLine(`   ${step.description}`);
		outputChannel.appendLine(`📥 Params: ${JSON.stringify(params)}`);

		let r: DispatchResult | undefined;
		for (let attempt = 1; attempt <= retries + 1; attempt++) {
			r = await dispatch(name, params, { source: 'user' });
			// Unknown commands and bad arguments will not succeed on retry.
			if (r.ok || r.error?.code === 'UNKNOWN_COMMAND' || r.error?.code === 'INVALID_ARGS' || attempt > retries) break;
			totalRetries++;
			outputChannel.appendLine(`   ⚠️ Attempt ${attempt} failed (${r.error?.code}), retrying in ${retryDelay}ms...`);
			await new Promise(res => setTimeout(res, retryDelay));
		}
		const out = r!.text;
		if (r!.ok && step.captureRef) {
			const m = out.match(/\[ref=([a-z]*\d+(?:e\d+)?)\]/i);
			if (m) { variables.set(step.captureRef, m[1]); outputChannel.appendLine(`📌 Captured ref: ${step.captureRef} = "${m[1]}"`); }
		}
		if (r!.ok && step.captureValue && step.capturePattern) {
			try {
				const m = out.match(new RegExp(step.capturePattern));
				if (m?.[1]) { variables.set(step.captureValue, m[1]); outputChannel.appendLine(`📌 Captured value: ${step.captureValue} = "${m[1]}"`); }
			} catch { /* ignore bad pattern */ }
		}
		outputChannel.appendLine('📤 Result:');
		outputChannel.appendLine(out.length > 2000 ? out.substring(0, 2000) + '\n... [truncated]' : out || '(no output)');
		if (r!.ok) {
			passed++;
			outputChannel.appendLine(`✅ Step ${n} completed`);
		} else {
			failed++;
			outputChannel.appendLine(`❌ Step ${n} FAILED`);
			if (step.stopOnError !== false && script.stopOnError !== false) {
				outputChannel.appendLine('\n⛔ Script stopped due to error');
				break;
			}
		}
	}
	outputChannel.appendLine(`\n${'═'.repeat(70)}`);
	outputChannel.appendLine(`📊 SCRIPT COMPLETED: ✅ ${passed} passed, ❌ ${failed} failed out of ${n} steps`);
	if (totalRetries > 0) outputChannel.appendLine(`   🔄 Total retries: ${totalRetries}`);
	outputChannel.appendLine(`${'═'.repeat(70)}\n`);
	if (failed === 0) vscode.window.showInformationMessage(`Script completed: ${passed} steps successful`);
	else vscode.window.showWarningMessage(`Script completed: ${passed} passed, ${failed} failed`);
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export async function activate(context: vscode.ExtensionContext) {
	outputChannel = vscode.window.createOutputChannel('WebCure Tools');
	setStepRecorderOutputChannel(outputChannel);
	setRegistryLogger(outputChannel);
	const reg: vscode.Disposable[] = [];
	const command = (id: string, fn: (...args: any[]) => any) => reg.push(vscode.commands.registerCommand(id, fn));

	initRecorder((isActive, actions) => {
		void context.workspaceState.update('webcure.recordedActions', actions);
		void context.workspaceState.update('webcure.isRecording', isActive);
		refreshContext();
	});

	// 1. Language Model tools (one registry, shared with every other entry point).
	reg.push(...registerLanguageModelTools());

	// 2. File bridge.
	if (vscode.workspace.getConfiguration('webcure').get<boolean>('bridge.enabled', true)) {
		const dir = startBridge(context, outputChannel);
		if (dir) reg.push({ dispose: () => stopBridge() });
	}

	// 3. API server.
	const apiServer = new ApiServer(outputChannel);
	reg.push({ dispose: () => apiServer.stop() });
	if (vscode.workspace.getConfiguration('webcure').get<boolean>('api.enabled', false)) void startApi(apiServer, false);

	command('webcure.startApiServer', () => startApi(apiServer, true));
	command('webcure.stopApiServer', () => {
		apiServer.stop();
		vscode.window.showInformationMessage('WebCure API Server stopped');
	});
	command('webcure.copyApiToken', async () => {
		if (!apiServer.tokenPath) {
			const port = await startApi(apiServer, true);
			if (!port) return;
		}
		const token = fs.readFileSync(apiServer.tokenPath, 'utf-8').trim();
		await vscode.env.clipboard.writeText(token);
		vscode.window.showInformationMessage('WebCure API token copied to clipboard (set it as WEBCURE_TOKEN for remote scripts).');
	});

	reg.push(vscode.workspace.onDidChangeConfiguration(async e => {
		if (e.affectsConfiguration('webcure.api.enabled') || e.affectsConfiguration('webcure.api.port') || e.affectsConfiguration('webcure.api.host')) {
			apiServer.stop();
			if (vscode.workspace.getConfiguration('webcure').get<boolean>('api.enabled', false)) await startApi(apiServer, true);
		}
	}));

	// Context keys + status bar.
	statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
	reg.push(statusItem);
	const offState = BrowserManager.onStateChange(() => refreshContext());
	reg.push({ dispose: offState });
	const timer = setInterval(() => refreshContext(), 1500);
	reg.push({ dispose: () => clearInterval(timer) });
	refreshContext(true);

	// 4. Legacy API-script recording (action log -> webcure Python client script).
	command('webcure.startRecording', () => {
		startRecording();
		outputChannel.show(false);
		outputChannel.appendLine(`\n${'='.repeat(60)}`);
		outputChannel.appendLine(`[${new Date().toISOString()}] WebCure: API script recording started. Use browser commands, then run "Stop Recording".`);
		outputChannel.appendLine(`${'='.repeat(60)}\n`);
		refreshContext();
	});

	command('webcure.stopRecording', async () => {
		// The step recorder handles its own output generation.
		if (isStepRecording()) {
			await stopStepRecorder();
			refreshContext();
			return;
		}
		let actions = stopRecording();
		if (actions.length === 0) actions = context.workspaceState.get<any[]>('webcure.recordedActions', []);
		void context.workspaceState.update('webcure.recordedActions', undefined);
		void context.workspaceState.update('webcure.isRecording', undefined);
		refreshContext();

		outputChannel.appendLine(`WebCure: API script recording stopped (${actions.length} action(s)).`);
		if (actions.length === 0) {
			vscode.window.showWarningMessage('WebCure: No actions recorded');
			return;
		}
		if (!apiServer.actualPort) await startApi(apiServer, true);
		const doc = await vscode.workspace.openTextDocument({ language: 'python', content: generatePythonScript(actions) });
		await vscode.window.showTextDocument(doc);
		vscode.window.showInformationMessage(`WebCure: Generated Python script with ${actions.length} actions`);
	});

	// 5. Step recorder.
	command('webcure.startStepRecorder', async () => {
		const modeChoice = await vscode.window.showQuickPick(
			[
				{ label: '$(markdown) Markdown + Screenshots', description: 'Save steps as a Markdown file with screenshots', value: 'markdown' as RecordingMode },
				{ label: '$(code) Python Test Script', description: 'Generate a Playwright Python test script', value: 'python' as RecordingMode },
				{ label: '$(beaker) Python + Helium Test Script', description: 'Generate a Helium (Selenium) Python test script', value: 'helium' as RecordingMode },
				{ label: '$(files) Both', description: 'Save Markdown with screenshots AND generate Playwright Python script', value: 'both' as RecordingMode },
			],
			{ placeHolder: 'Choose recording output format' },
		);
		if (!modeChoice) return;
		const options: RecordingOptions = {};

		if (modeChoice.value === 'markdown' || modeChoice.value === 'both') {
			const folderName = await vscode.window.showInputBox({
				prompt: 'Folder name for the recording (leave blank for auto-generated name)',
				placeHolder: 'e.g. MyTest_LoginFlow',
				ignoreFocusOut: true,
			});
			if (folderName === undefined) return;
			if (folderName.trim()) options.folderName = folderName.trim();
		}
		if (modeChoice.value !== 'markdown') {
			const scriptName = await vscode.window.showInputBox({
				prompt: 'Python script filename (.py will be added if missing)',
				value: 'test_recording.py',
				ignoreFocusOut: true,
			});
			if (scriptName === undefined) return;
			if (scriptName.trim()) options.scriptName = scriptName.trim();
			const waitInput = await vscode.window.showInputBox({
				prompt: 'Default wait between steps in seconds (e.g. 1). Leave blank to skip.',
				placeHolder: 'e.g. 1',
				ignoreFocusOut: true,
				validateInput: v => {
					if (!v || v.trim() === '') return undefined;
					const num = parseFloat(v);
					return (isNaN(num) || num < 0) ? 'Enter a non-negative number or leave blank' : undefined;
				},
			});
			if (waitInput === undefined) return;
			const waitSecs = waitInput.trim() ? parseFloat(waitInput.trim()) : 0;
			if (waitSecs > 0) options.defaultWaitSeconds = waitSecs;
		}

		// E-5: default to the current page, else the last URL used.
		const current = BrowserManager.getExistingPage()?.url();
		const lastUrl = context.globalState.get<string>('webcure.lastRecorderUrl', '');
		const initialUrl = await vscode.window.showInputBox({
			prompt: 'Initial URL to navigate to (leave blank to record from the current page)',
			value: current && current !== 'about:blank' ? current : lastUrl,
			ignoreFocusOut: true,
		});
		if (initialUrl === undefined) return;
		if (initialUrl.trim()) void context.globalState.update('webcure.lastRecorderUrl', initialUrl.trim());
		const sameAsCurrent = !!current && initialUrl.trim() === current;
		await startStepRecorder(sameAsCurrent ? undefined : (initialUrl.trim() || undefined), modeChoice.value, options);
		refreshContext();
	});

	command('webcure.stopStepRecorder', async () => {
		await stopStepRecorder();
		refreshContext();
	});
	command('webcure.insertSleepStep', () => insertSleepStep());

	// 5b. Assertions during step recording.
	command('webcure.assertElement', async () => {
		const assertType = await vscode.window.showQuickPick(
			[
				{ label: '$(eye)  Visible', description: 'Assert element is visible on page', value: 'assert_visible' },
				{ label: '$(eye-closed)  Not Visible', description: 'Assert element is NOT visible', value: 'assert_not_visible' },
				{ label: '$(symbol-string)  Text', description: 'Assert element contains specific text', value: 'assert_text' },
				{ label: '$(symbol-variable)  Value', description: 'Assert input/select has specific value', value: 'assert_value' },
				{ label: '$(check)  Checked', description: 'Assert checkbox/radio is checked', value: 'assert_checked' },
				{ label: '$(close)  Not Checked', description: 'Assert checkbox/radio is NOT checked', value: 'assert_not_checked' },
				{ label: '$(debug-start)  Enabled', description: 'Assert element is enabled', value: 'assert_enabled' },
				{ label: '$(debug-pause)  Disabled', description: 'Assert element is disabled', value: 'assert_disabled' },
				{ label: '$(tag)  Attribute', description: 'Assert element attribute has value', value: 'assert_attribute' },
			],
			{ placeHolder: 'Choose assertion type, then click the target element on the page' },
		);
		if (assertType) activateAssertionMode(assertType.value as any);
	});
	command('webcure.assertPageTitle', () => assertPageTitle());
	command('webcure.assertPageUrl', () => assertPageUrl());
	command('webcure.assertElementCount', () => activateAssertionMode('assert_count'));
	command('webcure.assertSnapshot', () => assertPageSnapshot());

	// 6. Script runner.
	command('webcure.runScript', async (arg?: vscode.Uri | string) => {
		let filePath = typeof arg === 'string' ? arg : arg instanceof vscode.Uri ? arg.fsPath : undefined;
		if (!filePath) {
			const picked = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'WebCure script': ['json'] }, openLabel: 'Run script' });
			filePath = picked?.[0]?.fsPath;
		}
		if (!filePath) return;
		try {
			await runScriptFile(filePath);
		} catch (error: any) {
			outputChannel.appendLine(`❌ Failed to run script: ${error.message}`);
			vscode.window.showErrorMessage(`Failed to run script: ${error.message}`);
		}
	});

	// 7. Test commands (command palette).
	registerTestCommands(command);

	context.subscriptions.push(...reg);
	outputChannel.appendLine(`WebCure ${context.extension?.packageJSON?.version ?? ''} activated: ${TOOL_SPECS.length} tools registered.`);
}

// ---------------------------------------------------------------------------
// Test commands
// ---------------------------------------------------------------------------

function registerTestCommands(command: (id: string, fn: (...args: any[]) => any) => void) {
	const ask = (prompt: string, value?: string, placeHolder?: string) => vscode.window.showInputBox({ prompt, value, placeHolder, ignoreFocusOut: true });

	command('webcure.testNavigate', async () => {
		const url = await ask('URL to navigate to', BrowserManager.getExistingPage()?.url() ?? 'https://');
		if (url) await runForTest('navigate', { url });
	});

	command('webcure.testResize', async () => {
		const preset = await vscode.window.showQuickPick([
			{ label: 'Fullscreen', value: 'fullscreen' },
			{ label: 'Custom Size', value: 'custom' },
		]);
		if (preset?.value === 'fullscreen') {
			await runForTest('resize', { preset: 'fullscreen' });
		} else if (preset?.value === 'custom') {
			const w = await ask('Width', '1920');
			const h = await ask('Height', '1080');
			if (w && h) await runForTest('resize', { width: parseInt(w), height: parseInt(h) });
		}
	});

	command('webcure.testExtract', async () => {
		const selector = await ask('CSS selector (leave empty for full page)');
		if (selector === undefined) return;
		await runForTest('extract', { selector: selector || undefined, maxLength: 8000, trimWhitespace: true });
	});

	command('webcure.testClick', async () => {
		const p = await gatherElementTargetParams('Click');
		if (p) await runForTest('click', p);
	});

	command('webcure.testHover', async () => {
		const p = await gatherElementTargetParams('Hover');
		if (p) await runForTest('hover', p);
	});

	command('webcure.testType', async () => {
		const p = await gatherElementTargetParams('Type');
		if (!p) return;
		const value = await ask('Text to type');
		if (value === undefined) return;
		await runForTest('type', { ...p, value });
	});

	// E-6: target fields and filePath are passed separately.
	command('webcure.testTypeFromFile', async () => {
		const p = await gatherElementTargetParams('Type from file');
		if (!p) return;
		const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Type contents of this file' });
		const filePath = picked?.[0]?.fsPath;
		if (!filePath) return;
		await runForTest('typeFromFile', { ...p, filePath });
	});

	command('webcure.testWaitFor', async () => {
		const waitType = await vscode.window.showQuickPick([
			{ label: 'Wait for text to appear', value: 'appear' },
			{ label: 'Wait for text to disappear', value: 'disappear' },
			{ label: 'Wait fixed time', value: 'time' },
			{ label: 'Wait until the app is idle (no spinners / pending XHR)', value: 'idle' },
		]);
		if (waitType?.value === 'appear') {
			const text = await ask('Text to wait for');
			if (text) await runForTest('waitFor', { text });
		} else if (waitType?.value === 'disappear') {
			const textGone = await ask('Text to wait to disappear');
			if (textGone) await runForTest('waitFor', { textGone });
		} else if (waitType?.value === 'time') {
			const time = await ask('Seconds to wait', '2');
			if (time) await runForTest('waitFor', { time: parseFloat(time) });
		} else if (waitType?.value === 'idle') {
			await runForTest('waitIdle', {});
		}
	});

	command('webcure.testWaitForElement', async () => {
		const p = await gatherElementTargetParams('Wait for element');
		if (!p) return;
		const state = await vscode.window.showQuickPick(['visible', 'hidden', 'attached', 'detached'], { placeHolder: 'State to wait for' });
		if (state) await runForTest('waitForElement', { ...p, state });
	});

	command('webcure.testSelectOption', async () => {
		const p = await gatherElementTargetParams('Select option');
		if (!p) return;
		const values = await ask('Values to select (comma-separated)');
		if (values) await runForTest('selectOption', { ...p, values: values.split(',').map(v => v.trim()) });
	});

	command('webcure.testFillForm', async () => {
		const json = await ask('Fields JSON', '[{"label":"User name","value":"testuser"}]');
		if (!json) return;
		let fields: unknown;
		try { fields = JSON.parse(json); } catch (e) {
			vscode.window.showErrorMessage(`Invalid JSON: ${e}`);
			return;
		}
		await runForTest('fillForm', { fields });
	});

	command('webcure.testScreenshot', async () => {
		const scope = await vscode.window.showQuickPick([
			{ label: 'Viewport only', value: 'viewport' },
			{ label: 'Full page', value: 'fullpage' },
			{ label: 'Element', value: 'element' },
		]);
		if (!scope) return;
		let params: Record<string, unknown> = { type: 'png' };
		if (scope.value === 'fullpage') params.fullPage = true;
		else if (scope.value === 'element') {
			const p = await gatherElementTargetParams('Screenshot');
			if (!p) return;
			params = { ...params, ...p };
		}
		await runForTest('screenshot', params);
	});

	command('webcure.testClose', () => runForTest('close', {}));

	command('webcure.testConsoleMessages', async () => {
		const onlyErrors = await vscode.window.showQuickPick([
			{ label: 'All messages', value: false },
			{ label: 'Errors only', value: true },
		]);
		if (onlyErrors) await runForTest('consoleMessages', { onlyErrors: onlyErrors.value });
	});

	command('webcure.testDrag', async () => {
		const start = await gatherElementTargetParams('Drag: START element');
		if (!start) return;
		const end = await gatherElementTargetParams('Drag: END element');
		if (!end) return;
		await runForTest('drag', {
			startRef: start.ref, startSelector: start.selector, startText: start.text, startElement: start.element,
			endRef: end.ref, endSelector: end.selector, endText: end.text, endElement: end.element,
		});
	});

	command('webcure.testEvaluate', async () => {
		const fn = await ask('JavaScript expression', '() => document.title');
		if (fn) await runForTest('evaluate', { function: fn });
	});

	command('webcure.testFileUpload', async () => {
		const picked = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Upload' });
		if (!picked?.length) return;
		const selector = await ask('File input selector (leave blank to auto-detect)', 'input[type="file"]');
		if (selector === undefined) return;
		await runForTest('fileUpload', { paths: picked.map(u => u.fsPath), selector: selector || undefined });
	});

	command('webcure.testHandleDialog', async () => {
		const accept = await vscode.window.showQuickPick([{ label: 'Accept', value: true }, { label: 'Dismiss', value: false }]);
		if (accept) await runForTest('handleDialog', { accept: accept.value });
	});

	command('webcure.testNavigateBack', () => runForTest('navigateBack', {}));
	command('webcure.testNetworkRequests', () => runForTest('networkRequests', {}));

	command('webcure.testPressKey', async () => {
		const key = await ask('Key to press', 'Enter');
		if (key) await runForTest('pressKey', { key });
	});

	command('webcure.testSnapshot', () => runForTest('snapshot', {}));

	command('webcure.testTabs', async () => {
		const action = await vscode.window.showQuickPick([
			{ label: 'List tabs', value: 'list' },
			{ label: 'New tab', value: 'new' },
			{ label: 'Close tab', value: 'close' },
			{ label: 'Select tab', value: 'select' },
		]);
		if (action?.value === 'list' || action?.value === 'new') {
			await runForTest('tabs', { action: action.value });
		} else if (action) {
			const index = await ask('Tab index (1-based)', '1');
			if (index) await runForTest('tabs', { action: action.value, index: parseInt(index) });
		}
	});

	command('webcure.testFind', async () => {
		const p = await gatherElementTargetParams('Find', false);
		if (p) await runForTest('find', p);
	});

	command('webcure.testInteract', async () => {
		const p = await gatherElementTargetParams('Interact');
		if (!p) return;
		const action = await vscode.window.showQuickPick(['click', 'type', 'hover', 'clear', 'select', 'focus', 'check', 'uncheck', 'press']);
		if (!action) return;
		const params: Record<string, unknown> = { ...p, action };
		if (action === 'type' || action === 'select' || action === 'press') {
			const value = await ask(`Value for ${action}`);
			if (value === undefined) return;
			params.value = value;
		}
		await runForTest('interact', params);
	});

	command('webcure.testScrapeMenu', () => runForTest('scrapeMenu', {}));
	command('webcure.testScrapePage', () => runForTest('scrapePage', { includeFormFields: true, includeTables: true, includeFilters: true, maxTableRows: 10 }));

	command('webcure.testOpenMenu', async () => {
		const path = await ask('Menu path', undefined, 'Admin > Identity Repository > Users');
		if (path) await runForTest('openMenu', { path });
	});

	command('webcure.testExtractTable', async () => {
		const format = await vscode.window.showQuickPick(['markdown', 'csv', 'json'], { placeHolder: 'Output format' });
		if (format) await runForTest('extractTable', { format });
	});

	command('webcure.testAssert', async () => {
		const kind = await vscode.window.showQuickPick(['visible', 'hidden', 'text', 'value', 'checked', 'enabled', 'count', 'title', 'url', 'pageContains'], { placeHolder: 'Assertion kind' });
		if (!kind) return;
		let target: Record<string, unknown> = {};
		if (!['title', 'url', 'pageContains'].includes(kind)) {
			const p = await gatherElementTargetParams(`Assert ${kind}`);
			if (!p) return;
			target = p;
		}
		let expected: string | undefined;
		if (['text', 'value', 'count', 'title', 'url', 'pageContains'].includes(kind)) {
			expected = await ask('Expected value');
			if (expected === undefined) return;
		}
		await runForTest('assert', { ...target, kind, expected: kind === 'count' ? Number(expected) : expected });
	});

	command('webcure.testSession', async () => {
		const action = await vscode.window.showQuickPick(['save', 'load', 'list', 'delete'], { placeHolder: 'Session action' });
		if (!action) return;
		let name: string | undefined;
		if (action !== 'list') {
			name = await ask('Session name', 'default');
			if (!name) return;
		}
		await runForTest('session', { action, name });
	});

	command('webcure.testMenu', async () => {
		const choice = await vscode.window.showQuickPick([
			{ label: '$(globe) Navigate to URL', command: 'webcure.testNavigate' },
			{ label: '$(eye) Snapshot', command: 'webcure.testSnapshot' },
			{ label: '$(search) Find Element', command: 'webcure.testFind' },
			{ label: '$(play) Click Element', command: 'webcure.testClick' },
			{ label: '$(eye) Hover Element', command: 'webcure.testHover' },
			{ label: '$(edit) Type Text', command: 'webcure.testType' },
			{ label: '$(file) Type From File', command: 'webcure.testTypeFromFile' },
			{ label: '$(list-selection) Select Option', command: 'webcure.testSelectOption' },
			{ label: '$(checklist) Fill Form', command: 'webcure.testFillForm' },
			{ label: '$(zap) Interact', command: 'webcure.testInteract' },
			{ label: '$(keyboard) Press Key', command: 'webcure.testPressKey' },
			{ label: '$(clock) Wait For…', command: 'webcure.testWaitFor' },
			{ label: '$(watch) Wait For Element', command: 'webcure.testWaitForElement' },
			{ label: '$(pass) Assert', command: 'webcure.testAssert' },
			{ label: '$(list-tree) Open Menu Path', command: 'webcure.testOpenMenu' },
			{ label: '$(table) Extract Table', command: 'webcure.testExtractTable' },
			{ label: '$(file-text) Extract Text', command: 'webcure.testExtract' },
			{ label: '$(list-tree) Scrape Menu', command: 'webcure.testScrapeMenu' },
			{ label: '$(table) Scrape Page', command: 'webcure.testScrapePage' },
			{ label: '$(device-camera) Screenshot', command: 'webcure.testScreenshot' },
			{ label: '$(key) Session (save/load login)', command: 'webcure.testSession' },
			{ label: '$(multiple-windows) Manage Tabs', command: 'webcure.testTabs' },
			{ label: '$(screen-full) Resize Window', command: 'webcure.testResize' },
			{ label: '$(arrow-left) Navigate Back', command: 'webcure.testNavigateBack' },
			{ label: '$(terminal) Console Messages', command: 'webcure.testConsoleMessages' },
			{ label: '$(globe) Network Requests', command: 'webcure.testNetworkRequests' },
			{ label: '$(code) Evaluate JavaScript', command: 'webcure.testEvaluate' },
			{ label: '$(cloud-upload) File Upload', command: 'webcure.testFileUpload' },
			{ label: '$(record) Start Recording', command: 'webcure.startRecording' },
			{ label: '$(primitive-square) Stop Recording', command: 'webcure.stopRecording' },
			{ label: '$(close) Close Browser', command: 'webcure.testClose' },
		]);
		if (choice) void vscode.commands.executeCommand(choice.command);
	});
}

/** Asks how to target an element. Returns TargetInput fields plus `element` (a human label). */
async function gatherElementTargetParams(operation: string, includeRef = true): Promise<Record<string, any> | null> {
	const methods = [
		...(includeRef ? [{ label: '$(key) By Ref (from Snapshot/Find)', value: 'ref' }] : []),
		{ label: '$(search) By Visible Text', value: 'text' },
		{ label: '$(person) By Role + Name', value: 'role' },
		{ label: '$(tag) By Label', value: 'label' },
		{ label: '$(code) By CSS / XPath Selector', value: 'selector' },
	];
	const method = await vscode.window.showQuickPick(methods, { placeHolder: `${operation}: how to find the element?` });
	if (!method) return null;

	const params: Record<string, any> = {};
	if (method.value === 'role') {
		const role = await vscode.window.showQuickPick(['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'tab', 'menuitem', 'row', 'cell', 'heading'], { placeHolder: 'ARIA role' });
		if (!role) return null;
		const name = await vscode.window.showInputBox({ prompt: 'Accessible name (optional)' });
		if (name === undefined) return null;
		params.role = role;
		if (name) params.name = name;
	} else {
		const prompts: Record<string, string> = { ref: 'Element ref (e.g. e12 or w1)', text: 'Visible text', label: 'Field label', selector: 'CSS or XPath selector' };
		const v = await vscode.window.showInputBox({ prompt: prompts[method.value] });
		if (!v) return null;
		params[method.value] = v;
	}
	params.element = params.text ?? params.label ?? params.selector ?? params.ref ?? `${params.role}${params.name ? ` "${params.name}"` : ''}`;
	return params;
}

export async function deactivate() {
	stopBridge();
	await BrowserManager.dispose();
}
