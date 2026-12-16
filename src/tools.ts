/**
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// ---------------------------------------------------------------------------
// WebCure -- Core browser tools (explorer_*)
// ---------------------------------------------------------------------------
//
// Every element-targeting tool accepts the same target fields (see
// core/targeting.ts): ref, selector, text, role+name, label, placeholder,
// testId, exact, nth, frame, within, toLeftOf/toRightOf/above/below/near.
// Failures throw ToolError so callers get {code, message, hint}.
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as fs from 'fs';
import type { Locator, Page } from 'playwright-core';
import { BrowserManager } from './browserManager';
import { markAgentUpload } from './recorder/step-recorder';
import { ToolError, textPart, imagePart, result, textResult, truncate } from './core/errors';
import { getBrowserSettings, getMaxOutputChars, isEvaluateAllowed } from './core/settings';
import { describeTarget, hasTarget, resolveAll, resolveTarget } from './core/targeting';
import { captureSnapshot, countRefs, filterSnapshot } from './core/snapshot';
import {
	artifactPath, locate, pickTarget, prepared, requireTarget, resolveUserPath, stringify,
	targetLabel, waitAfter, withData, withDialogCapture,
} from './tools/common';

export { ScrapeMenuTool, ScrapePageTool } from './tools/scrape-tools';

type Opts<T> = vscode.LanguageModelToolInvocationOptions<T>;
type Prep<T> = vscode.LanguageModelToolInvocationPrepareOptions<T>;
type WaitAfter = number | 'load' | 'domcontentloaded' | 'networkidle';

/** Target fields accepted by every element tool. */
export interface TargetInput {
	element?: string;
	ref?: string;
	selector?: string;
	text?: string;
	role?: string;
	name?: string;
	label?: string;
	placeholder?: string;
	testId?: string;
	exact?: boolean;
	nth?: number;
	frame?: string;
	within?: string;
	toLeftOf?: string;
	toRightOf?: string;
	above?: string;
	below?: string;
	near?: string;
	timeout?: number;
}

function normalizeUrl(url: string): string {
	const u = url.trim();
	if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
	if (u.startsWith('/')) return `file://${u}`;
	if (/^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(u)) return `http://${u}`;
	return `https://${u}`;
}

async function pageSummary(page: Page): Promise<string> {
	const title = await page.title().catch(() => '');
	return `URL: ${page.url()}\nTitle: ${title}`;
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

export interface NavigateParams {
	url?: string;
	action?: 'goto' | 'back' | 'forward' | 'reload';
	waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
	timeout?: number;
	newTab?: boolean;
}
export class NavigateTool implements vscode.LanguageModelTool<NavigateParams> {
	async prepareInvocation(options: Prep<NavigateParams>) {
		const { url, action } = options.input;
		const what = action && action !== 'goto' ? action : `to ${url}`;
		return prepared(`Navigating ${what}`, { title: 'Open webpage', message: `Navigate ${what}` });
	}
	async invoke(options: Opts<NavigateParams>) {
		const { url, action = 'goto', waitUntil = 'load', timeout = 60000, newTab } = options.input;
		let page = await BrowserManager.getPage();
		if (action === 'back') {
			const r = await page.goBack({ waitUntil, timeout });
			return textResult(`${r ? 'Navigated back' : 'No previous page in history'}\n${await pageSummary(page)}`);
		}
		if (action === 'forward') {
			const r = await page.goForward({ waitUntil, timeout });
			return textResult(`${r ? 'Navigated forward' : 'No next page in history'}\n${await pageSummary(page)}`);
		}
		if (action === 'reload') {
			await page.reload({ waitUntil, timeout });
			return textResult(`Reloaded\n${await pageSummary(page)}`);
		}
		if (!url) throw new ToolError('INVALID_ARGS', 'url is required for navigate.', 'Pass url, or action=back|forward|reload.');
		const target = normalizeUrl(url);
		if (newTab) page = await BrowserManager.newTab();
		const started = Date.now();
		try {
			const response = await page.goto(target, { waitUntil, timeout });
			const status = response ? ` (HTTP ${response.status()})` : '';
			return withData(textResult(`Navigated to ${page.url()}${status}\nTitle: ${await page.title()}`),
				{ url: page.url(), title: await page.title(), status: response?.status() });
		} catch (error: any) {
			if (error?.message?.includes('Download is starting')) {
				const d = await BrowserManager.waitForDownload(30000, started).catch(() => undefined);
				if (d?.path) return textResult(`Download completed.\nFile saved to: ${d.path}`);
				return textResult(`Download started for ${target}. Use explorer_downloads to check its status.`);
			}
			throw error;
		}
	}
}

export interface NavigateBackParams {}
export class NavigateBackTool implements vscode.LanguageModelTool<NavigateBackParams> {
	async prepareInvocation() { return prepared('Going back', { title: 'Navigate back', message: 'Go back to the previous page' }); }
	async invoke() {
		const page = await BrowserManager.getPage();
		const r = await page.goBack({ waitUntil: 'load' });
		return textResult(`${r ? 'Navigated back' : 'No previous page in history'}\n${await pageSummary(page)}`);
	}
}

export interface ResizeParams { preset?: 'fullscreen' | 'mobile' | 'tablet' | 'desktop'; width?: number; height?: number; }
const RESIZE_PRESETS: Record<string, { width: number; height: number }> = {
	mobile: { width: 390, height: 844 },
	tablet: { width: 820, height: 1180 },
	desktop: { width: 1440, height: 900 },
};
export class ResizeTool implements vscode.LanguageModelTool<ResizeParams> {
	async prepareInvocation(options: Prep<ResizeParams>) {
		const { preset, width, height } = options.input;
		return prepared(`Resizing viewport to ${preset ?? `${width}x${height}`}`);
	}
	async invoke(options: Opts<ResizeParams>) {
		const page = await BrowserManager.getPage();
		const { preset } = options.input;
		if (preset === 'fullscreen') {
			try {
				const cdp = await page.context().newCDPSession(page);
				const { windowId } = await cdp.send('Browser.getWindowForTarget');
				await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
				await page.waitForTimeout(300);
				const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId });
				const width = bounds.width || 1920;
				const height = (bounds.height || 1080) - 85;
				await page.setViewportSize({ width, height });
				await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'maximized' } });
				await cdp.detach().catch(() => undefined);
				return textResult(`Viewport set to ${width}x${height} (maximized window)`);
			} catch (error: any) {
				await page.setViewportSize({ width: 1920, height: 1080 });
				return textResult(`Viewport set to 1920x1080 (window maximize unavailable: ${error.message})`);
			}
		}
		const p = preset ? RESIZE_PRESETS[preset] : undefined;
		const width = p?.width ?? options.input.width ?? 1366;
		const height = p?.height ?? options.input.height ?? 768;
		if (width < 100 || height < 100 || width > 7680 || height > 4320) {
			throw new ToolError('INVALID_ARGS', `Invalid viewport ${width}x${height}.`, 'Use 100–7680 wide and 100–4320 high.');
		}
		await page.setViewportSize({ width, height });
		return textResult(`Viewport set to ${width}x${height}`);
	}
}

export interface TabsParams { action: 'list' | 'new' | 'close' | 'select'; index?: number; url?: string; title?: string; }
export class TabsTool implements vscode.LanguageModelTool<TabsParams> {
	async prepareInvocation(options: Prep<TabsParams>) {
		const { action, index } = options.input;
		const msg = `Tabs: ${action}${index !== undefined ? ` #${index}` : ''}`;
		return action === 'close' ? prepared(msg, { title: 'Close tab', message: msg }) : prepared(msg);
	}
	async invoke(options: Opts<TabsParams>) {
		const { action, url, title } = options.input;
		let index = options.input.index;
		const list = async () => {
			const tabs = await BrowserManager.listTabs();
			const text = tabs.map(t => `${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url}`).join('\n');
			return withData(textResult(text || 'No tabs open'), tabs);
		};
		switch (action) {
			case 'list':
				await BrowserManager.getPage();
				return list();
			case 'new': {
				const p = await BrowserManager.newTab(url ? normalizeUrl(url) : undefined);
				return textResult(`Opened new tab${url ? ` at ${p.url()}` : ''}`);
			}
			case 'select': {
				if (index === undefined && title) {
					const tabs = await BrowserManager.listTabs();
					const needle = title.toLowerCase();
					const hit = tabs.find(t => t.title.toLowerCase().includes(needle)) ?? tabs.find(t => t.url.toLowerCase().includes(needle));
					if (!hit) throw new ToolError('NOT_FOUND', `No tab whose title or URL contains "${title}".`, 'Use action=list to see open tabs.');
					index = hit.index;
				}
				if (index === undefined) throw new ToolError('INVALID_ARGS', 'index is required to select a tab.', 'Tab indices are 1-based; use action=list to see them.');
				const p = await BrowserManager.selectTab(index);
				return textResult(`Selected tab ${index}\n${await pageSummary(p)}`);
			}
			case 'close': {
				const page = await BrowserManager.getPage();
				const pages = page.context().pages();
				if (index !== undefined && (index < 1 || index > pages.length)) {
					throw new ToolError('INVALID_ARGS', `Tab ${index} does not exist (${pages.length} open).`, 'Tab indices are 1-based; use action=list.');
				}
				const target = index !== undefined ? pages[index - 1] : page;
				await target.close();
				return textResult(`Closed tab${index !== undefined ? ` ${index}` : ''}`);
			}
			default:
				throw new ToolError('INVALID_ARGS', `Unknown tabs action "${action}".`, 'Use list, new, select or close.');
		}
	}
}

export interface CloseParams {}
export class CloseTool implements vscode.LanguageModelTool<CloseParams> {
	async prepareInvocation() { return prepared('Closing browser', { title: 'Close browser', message: 'Close the browser and end the session.' }); }
	async invoke() {
		await BrowserManager.dispose();
		return textResult('Browser closed');
	}
}

export interface InstallBrowserParams {}
export class InstallBrowserTool implements vscode.LanguageModelTool<InstallBrowserParams> {
	async prepareInvocation() { return prepared('Checking browser availability'); }
	async invoke() {
		const s = getBrowserSettings();
		try {
			const page = await BrowserManager.getPage();
			const version = page.context().browser()?.version() ?? 'persistent context';
			return textResult(`Browser is available (channel: ${s.channel}, version: ${version}). No installation needed.`);
		} catch (error: any) {
			throw new ToolError('NO_BROWSER', `Could not launch browser channel "${s.channel}": ${error.message}`,
				'Install Google Chrome or Microsoft Edge, or set webcure.browser.channel (chrome | msedge | chromium). For chromium run: npx playwright install chromium');
		}
	}
}

// ---------------------------------------------------------------------------
// Element actions
// ---------------------------------------------------------------------------

export interface ClickParams extends TargetInput {
	button?: 'left' | 'right' | 'middle';
	double?: boolean;
	modifiers?: ('Alt' | 'Control' | 'Meta' | 'Shift' | 'ControlOrMeta')[];
	force?: boolean;
	waitAfter?: WaitAfter;
}
export class ClickTool implements vscode.LanguageModelTool<ClickParams> {
	async prepareInvocation(options: Prep<ClickParams>) {
		const t = targetLabel(options.input);
		return prepared(`Click ${t}`, { title: 'Click element', message: `Click: ${t}` });
	}
	async invoke(options: Opts<ClickParams>) {
		const page = await BrowserManager.getPage();
		const { button = 'left', double, modifiers, force, timeout = 10000 } = options.input;
		const loc = await locate(page, options.input, { timeout: Math.min(timeout, 10000) });
		const { dialogNote } = await withDialogCapture(() => double
			? loc.dblclick({ button, modifiers, force, timeout })
			: loc.click({ button, modifiers, force, timeout }));
		await waitAfter(page, options.input.waitAfter);
		return textResult(`${double ? 'Double-clicked' : button === 'right' ? 'Right-clicked' : 'Clicked'} ${targetLabel(options.input)}${dialogNote}`);
	}
}

export interface HoverParams extends TargetInput {}
export class HoverTool implements vscode.LanguageModelTool<HoverParams> {
	async prepareInvocation(options: Prep<HoverParams>) { return prepared(`Hover ${targetLabel(options.input)}`); }
	async invoke(options: Opts<HoverParams>) {
		const page = await BrowserManager.getPage();
		const loc = await locate(page, options.input);
		await loc.hover({ timeout: options.input.timeout ?? 10000 });
		return textResult(`Hovered ${targetLabel(options.input)}`);
	}
}

export interface TypeParams extends TargetInput {
	value: string;
	submit?: boolean;
	slowly?: boolean;
	append?: boolean;
	waitAfter?: WaitAfter;
}
export class TypeTool implements vscode.LanguageModelTool<TypeParams> {
	async prepareInvocation(options: Prep<TypeParams>) {
		const t = targetLabel(options.input);
		return prepared(`Type into ${t}`, { title: 'Type text', message: `Type into: ${t}` });
	}
	async invoke(options: Opts<TypeParams>) {
		const page = await BrowserManager.getPage();
		const { value, submit, slowly, append, timeout = 10000 } = options.input;
		if (value === undefined || value === null) throw new ToolError('INVALID_ARGS', 'value (the text to type) is required.', '`text` targets an element by its visible text; put the text to type in `value`.');
		const loc = await locate(page, options.input);
		const str = String(value);
		if (slowly || append) {
			if (!append) await loc.fill('', { timeout });
			else await loc.focus({ timeout });
			await loc.pressSequentially(str, { delay: slowly ? 50 : 0, timeout: Math.max(timeout, str.length * 100) });
		} else {
			await loc.fill(str, { timeout });
		}
		let dialogNote = '';
		if (submit) dialogNote = (await withDialogCapture(() => loc.press('Enter', { timeout }))).dialogNote;
		await waitAfter(page, options.input.waitAfter);
		return textResult(`Typed ${str.length} character(s) into ${targetLabel(options.input)}${submit ? ' and pressed Enter' : ''}${dialogNote}`);
	}
}

export interface TypeFromFileParams extends TargetInput { filePath: string; submit?: boolean; }
export class TypeFromFileTool implements vscode.LanguageModelTool<TypeFromFileParams> {
	async prepareInvocation(options: Prep<TypeFromFileParams>) {
		const t = targetLabel(options.input);
		return prepared(`Type file content into ${t}`, { title: 'Type text from file', message: `**Target:** ${t}\n\n**File:** ${options.input.filePath}` });
	}
	async invoke(options: Opts<TypeFromFileParams>) {
		const page = await BrowserManager.getPage();
		const { filePath, submit } = options.input;
		if (!filePath) throw new ToolError('INVALID_ARGS', 'filePath is required.');
		const full = resolveUserPath(filePath);
		if (!fs.existsSync(full)) throw new ToolError('NOT_FOUND', `File not found: ${full}`);
		const content = fs.readFileSync(full, 'utf8');
		if (content.length === 0) return textResult(`File is empty: ${full}`);
		const loc = await locate(page, options.input);
		// fill() keeps newlines intact (type() would turn them into Enter key presses).
		await loc.fill(content, { timeout: options.input.timeout ?? 10000 });
		if (submit) await loc.press('Enter');
		return textResult(`Typed ${content.length} characters from ${full} into ${targetLabel(options.input)}`);
	}
}

export interface PressKeyParams extends TargetInput { key: string; repeat?: number; }
export class PressKeyTool implements vscode.LanguageModelTool<PressKeyParams> {
	async prepareInvocation(options: Prep<PressKeyParams>) {
		return prepared(`Press ${options.input.key}`, { title: 'Press key', message: options.input.key });
	}
	async invoke(options: Opts<PressKeyParams>) {
		const page = await BrowserManager.getPage();
		const { key, repeat = 1 } = options.input;
		if (!key) throw new ToolError('INVALID_ARGS', 'key is required (e.g. Enter, Tab, Escape, ArrowDown, Control+A).');
		const loc = hasTarget(pickTarget(options.input)) ? await locate(page, options.input) : undefined;
		const { dialogNote } = await withDialogCapture(async () => {
			for (let i = 0; i < Math.max(1, repeat); i++) {
				if (loc) await loc.press(key); else await page.keyboard.press(key);
			}
		});
		return textResult(`Pressed ${key}${repeat > 1 ? ` ×${repeat}` : ''}${loc ? ` on ${targetLabel(options.input)}` : ''}${dialogNote}`);
	}
}

async function isNativeSelect(loc: Locator): Promise<boolean> {
	return loc.evaluate((el: Element) => el.tagName === 'SELECT').catch(() => false);
}

/** Select options in a native <select> or a custom (ARIA / MUI) dropdown. */
async function selectInDropdown(page: Page, loc: Locator, values: string[], timeout: number): Promise<string[]> {
	if (await isNativeSelect(loc)) {
		return loc.selectOption(values, { timeout });
	}
	const chosen: string[] = [];
	for (const v of values) {
		await loc.click({ timeout });
		const option = page.getByRole('option', { name: v, exact: true })
			.or(page.getByRole('option', { name: v }))
			.or(page.getByRole('menuitem', { name: v }))
			.or(page.locator('li, [role="listitem"]').filter({ hasText: v }));
		await option.first().click({ timeout });
		chosen.push(v);
	}
	return chosen;
}

export interface SelectParams extends TargetInput { values: string[] | string; }
export class SelectTool implements vscode.LanguageModelTool<SelectParams> {
	async prepareInvocation(options: Prep<SelectParams>) {
		const t = targetLabel(options.input);
		const values = ([] as string[]).concat(options.input.values ?? []);
		return prepared(`Select ${values.join(', ')} in ${t}`, { title: 'Select option', message: `Select in: ${t}\n\nValues: ${values.join(', ')}` });
	}
	async invoke(options: Opts<SelectParams>) {
		const page = await BrowserManager.getPage();
		const values = ([] as string[]).concat(options.input.values ?? []).map(String);
		if (values.length === 0) throw new ToolError('INVALID_ARGS', 'values is required (option values or labels).');
		const loc = await locate(page, options.input);
		const selected = await selectInDropdown(page, loc, values, options.input.timeout ?? 10000);
		return textResult(`Selected ${selected.join(', ')} in ${targetLabel(options.input)}`);
	}
}

export interface FieldSpec extends TargetInput {
	name?: string;
	type?: 'textbox' | 'checkbox' | 'radio' | 'combobox' | 'slider';
	value: string | boolean | number;
}
/** Guess the field kind from the element so callers can omit `type`. */
async function inferFieldType(loc: Locator, value: unknown): Promise<NonNullable<FieldSpec['type']>> {
	const kind = await loc.evaluate((el: Element) => {
		const role = el.getAttribute('role') ?? '';
		if (el instanceof HTMLInputElement) {
			if (el.type === 'checkbox' || el.type === 'radio' || el.type === 'range') return el.type;
			return el.getAttribute('aria-autocomplete') || role === 'combobox' ? 'combobox' : 'textbox';
		}
		if (el instanceof HTMLSelectElement) return 'combobox';
		if (['checkbox', 'switch'].includes(role)) return 'checkbox';
		if (role === 'radio') return 'radio';
		if (['combobox', 'listbox'].includes(role)) return 'combobox';
		return 'textbox';
	}).catch(() => 'textbox');
	if (kind === 'range') return 'slider';
	if (kind === 'textbox' && typeof value === 'boolean') return 'checkbox';
	return kind as NonNullable<FieldSpec['type']>;
}
export interface FillFormParams { fields: FieldSpec[]; submit?: TargetInput; }
export class FillFormTool implements vscode.LanguageModelTool<FillFormParams> {
	async prepareInvocation(options: Prep<FillFormParams>) {
		const preview = (options.input.fields ?? []).slice(0, 8)
			.map(f => `${f.name ?? describeTarget(pickTarget(f))}: ${f.type === 'textbox' && /pass/i.test(f.name ?? '') ? '••••' : f.value}`).join('\n');
		return prepared('Fill form fields', { title: 'Fill form', message: 'Fields to fill:\n```\n' + preview + '\n```' });
	}
	async invoke(options: Opts<FillFormParams>) {
		const page = await BrowserManager.getPage();
		const fields = options.input.fields ?? [];
		if (fields.length === 0) throw new ToolError('INVALID_ARGS', 'fields is required.');
		const done: string[] = [];
		for (const f of fields) {
			const t = pickTarget(f);
			if (!hasTarget(t)) {
				if (!f.name) throw new ToolError('INVALID_ARGS', 'Each field needs a target (ref, selector, label, …) or a name used as its label.');
				t.label = f.name;
			}
			const label = f.name ?? describeTarget(t);
			let loc: Locator;
			try {
				loc = await resolveTarget(page, t, BrowserManager);
			} catch (e: any) {
				throw new ToolError('NOT_FOUND', `Field "${label}": ${e.plainMessage ?? e.message}`, `Filled so far: ${done.join(', ') || 'none'}.`);
			}
			const v = f.value;
			const type = f.type ?? await inferFieldType(loc, v);
			switch (type) {
				case 'checkbox':
					await loc.setChecked(v === true || String(v).toLowerCase() === 'true');
					break;
				case 'radio':
					await loc.check();
					break;
				case 'combobox':
					await selectInDropdown(page, loc, [String(v)], 10000);
					break;
				case 'slider':
					await loc.evaluate((el: Element, val: string) => {
						const input = el as HTMLInputElement;
						input.value = val;
						input.dispatchEvent(new Event('input', { bubbles: true }));
						input.dispatchEvent(new Event('change', { bubbles: true }));
					}, String(v));
					break;
				default:
					await loc.fill(String(v));
			}
			done.push(label);
		}
		if (options.input.submit && hasTarget(pickTarget(options.input.submit))) {
			await (await locate(page, options.input.submit)).click();
			return textResult(`Filled ${done.length} field(s) and submitted: ${done.join(', ')}`);
		}
		return textResult(`Filled ${done.length} field(s): ${done.join(', ')}`);
	}
}

export interface DragParams {
	startElement?: string; startRef?: string; startSelector?: string; startText?: string;
	endElement?: string; endRef?: string; endSelector?: string; endText?: string;
}
export class DragTool implements vscode.LanguageModelTool<DragParams> {
	async prepareInvocation(options: Prep<DragParams>) {
		const i = options.input;
		const from = i.startElement ?? i.startRef ?? i.startSelector ?? i.startText;
		const to = i.endElement ?? i.endRef ?? i.endSelector ?? i.endText;
		return prepared(`Drag ${from} to ${to}`, { title: 'Drag and drop', message: `From: ${from}\n\nTo: ${to}` });
	}
	async invoke(options: Opts<DragParams>) {
		const page = await BrowserManager.getPage();
		const i = options.input;
		const start = await locate(page, { ref: i.startRef, selector: i.startSelector, text: i.startText });
		const end = await locate(page, { ref: i.endRef, selector: i.endSelector, text: i.endText });
		try {
			await start.dragTo(end, { timeout: 10000 });
		} catch {
			const a = await start.boundingBox();
			const b = await end.boundingBox();
			if (!a || !b) throw new ToolError('NOT_VISIBLE', 'Drag source or target is not visible.');
			await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
			await page.mouse.down();
			await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 10 });
			await page.mouse.up();
		}
		return textResult(`Dragged ${i.startElement ?? 'source'} to ${i.endElement ?? 'target'}`);
	}
}

export interface FileUploadParams extends TargetInput { paths: string[] | string; }
export class FileUploadTool implements vscode.LanguageModelTool<FileUploadParams> {
	async prepareInvocation(options: Prep<FileUploadParams>) {
		const files = ([] as string[]).concat(options.input.paths ?? []);
		return prepared(`Upload ${files.length} file(s)`, { title: 'Upload files', message: `Files:\n- ${files.join('\n- ')}` });
	}
	async invoke(options: Opts<FileUploadParams>) {
		const page = await BrowserManager.getPage();
		const files = ([] as string[]).concat(options.input.paths ?? []).map(resolveUserPath);
		if (files.length === 0) throw new ToolError('INVALID_ARGS', 'paths is required.');
		const missing = files.filter(f => !fs.existsSync(f));
		if (missing.length) throw new ToolError('NOT_FOUND', `File(s) not found: ${missing.join(', ')}`);

		const t = pickTarget(options.input);
		const loc = hasTarget(t)
			? await resolveTarget(page, t, BrowserManager)
			: page.locator('input[type="file"]').first();
		const isFileInput = await loc.evaluate((el: Element) => el instanceof HTMLInputElement && el.type === 'file').catch(() => false);
		if (isFileInput) {
			await loc.setInputFiles(files);
		} else {
			// Trigger element (e.g. an "Upload" button) opens a file chooser.
			// Tell an active recorder to record these paths instead of prompting the user.
			markAgentUpload(files);
			try {
				const [chooser] = await Promise.all([
					page.waitForEvent('filechooser', { timeout: 10000 }),
					loc.click(),
				]);
				await chooser.setFiles(files);
			} finally {
				setTimeout(() => markAgentUpload(undefined), 1000);
			}
		}
		return textResult(`Uploaded ${files.length} file(s): ${files.join(', ')}`);
	}
}

export interface HandleDialogParams { accept: boolean; promptText?: string; }
export class HandleDialogTool implements vscode.LanguageModelTool<HandleDialogParams> {
	async prepareInvocation(options: Prep<HandleDialogParams>) { return prepared(`${options.input.accept ? 'Accept' : 'Dismiss'} next dialog`); }
	async invoke(options: Opts<HandleDialogParams>) {
		await BrowserManager.getPage();
		const last = BrowserManager.getLastDialogInfo();
		BrowserManager.setNextDialogAction(options.input.accept !== false, options.input.promptText);
		const prior = last?.handled ? `Last dialog (${last.type} "${last.message}") was auto-${last.response}. ` : '';
		return textResult(`${prior}The next dialog will be ${options.input.accept !== false ? 'accepted' : 'dismissed'}${options.input.promptText ? ` with prompt text "${options.input.promptText}"` : ''}. Call this BEFORE the action that opens it.`);
	}
}

// ---------------------------------------------------------------------------
// Reading the page
// ---------------------------------------------------------------------------

export interface ExtractParams extends TargetInput { maxLength?: number; trimWhitespace?: boolean; }
export class ExtractTool implements vscode.LanguageModelTool<ExtractParams> {
	async prepareInvocation(options: Prep<ExtractParams>) {
		return prepared(`Extracting text${hasTarget(pickTarget(options.input)) ? ` from ${targetLabel(options.input)}` : ''}`);
	}
	async invoke(options: Opts<ExtractParams>) {
		const page = await BrowserManager.getPage();
		let text: string;
		if (hasTarget(pickTarget(options.input))) {
			const loc = await locate(page, options.input, { timeout: options.input.timeout ?? 10000 });
			text = await loc.innerText();
		} else {
			text = await page.evaluate(() => document.body?.innerText ?? '');
		}
		if (options.input.trimWhitespace !== false) {
			text = text.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
		}
		return textResult(truncate(text, options.input.maxLength ?? 8000, 'Pass a larger maxLength or target a smaller element.'));
	}
}

export interface SnapshotParams { interactiveOnly?: boolean; within?: string; maxDepth?: number; maxChars?: number; }
export class SnapshotTool implements vscode.LanguageModelTool<SnapshotParams> {
	async prepareInvocation() { return prepared('Capturing accessibility snapshot'); }
	async invoke(options: Opts<SnapshotParams>) {
		const page = await BrowserManager.getPage();
		const input = options.input ?? {};
		const snap = await captureSnapshot(page);
		const yaml = filterSnapshot(snap.yaml, { interactiveOnly: input.interactiveOnly, within: input.within, maxDepth: input.maxDepth });
		const tabs = page.context().pages().length;
		const out: string[] = [
			`- Page URL: ${page.url()}`,
			`- Page Title: ${await page.title()}`,
		];
		if (tabs > 1) out.push(`- Open tabs: ${tabs} (use explorer_tabs to switch)`);
		if (input.within && !yaml) out.push(`- No node contains "${input.within}"`);
		out.push('- Page Snapshot:', '```yaml', truncate(yaml, input.maxChars ?? getMaxOutputChars(), 'Use interactiveOnly=true, within="<text>" or maxDepth to narrow the snapshot.'), '```');
		if (snap.hasRefs) {
			out.push(`\n${countRefs(yaml)} element refs. Use them as ref="eN" with explorer_click/type/select/etc. Refs expire when the page changes.`);
		} else {
			out.push('\nNote: this Playwright version does not provide element refs; target elements by role/name, label, or text instead.');
		}
		return textResult(out.join('\n'));
	}
}

export interface ScreenshotParams extends TargetInput {
	type?: 'png' | 'jpeg';
	fullPage?: boolean;
	outputPath?: string;
	includeImage?: boolean;
	quality?: number;
}
export class ScreenshotTool implements vscode.LanguageModelTool<ScreenshotParams> {
	async prepareInvocation(options: Prep<ScreenshotParams>) {
		const t = hasTarget(pickTarget(options.input)) ? ` of ${targetLabel(options.input)}` : ' of page';
		return prepared(`Capturing screenshot${t}`);
	}
	async invoke(options: Opts<ScreenshotParams>) {
		const page = await BrowserManager.getPage();
		const { fullPage = false, includeImage = true } = options.input;
		const type = options.input.type ?? 'png';
		const filePath = artifactPath('screenshot', type === 'jpeg' ? 'jpg' : 'png', options.input.outputPath);
		const shotOpts: any = { path: filePath, type, ...(type === 'jpeg' ? { quality: options.input.quality ?? 80 } : {}) };
		let buffer: Buffer;
		if (hasTarget(pickTarget(options.input))) {
			buffer = await (await locate(page, options.input)).screenshot(shotOpts);
		} else {
			buffer = await page.screenshot({ ...shotOpts, fullPage });
		}
		const parts: unknown[] = [textPart(`Saved screenshot to ${filePath}`)];
		if (includeImage && buffer.length < 4 * 1024 * 1024) {
			const img = imagePart(new Uint8Array(buffer), type === 'jpeg' ? 'image/jpeg' : 'image/png');
			if (img) parts.push(img);
		}
		return withData(result(parts), { path: filePath, bytes: buffer.length });
	}
}

export interface ConsoleParams { onlyErrors?: boolean; filter?: string; limit?: number; clear?: boolean; }
export class ConsoleMessagesTool implements vscode.LanguageModelTool<ConsoleParams> {
	async prepareInvocation() { return prepared('Reading console messages'); }
	async invoke(options: Opts<ConsoleParams>) {
		await BrowserManager.getPage();
		const { onlyErrors, filter, limit = 100, clear } = options.input ?? {};
		let items = BrowserManager.getConsoleMessages(onlyErrors);
		if (filter) {
			const f = filter.toLowerCase();
			items = items.filter(m => m.text.toLowerCase().includes(f));
		}
		const shown = items.slice(-limit);
		if (clear) BrowserManager.clearConsole();
		if (shown.length === 0) return withData(textResult('No console messages.'), []);
		const text = shown.map(m => `[${m.type}] ${m.text}`).join('\n');
		const header = items.length > shown.length ? `Showing last ${shown.length} of ${items.length} messages\n` : '';
		return withData(textResult(truncate(header + text, getMaxOutputChars())), shown);
	}
}

const STATIC_TYPES = new Set(['image', 'stylesheet', 'font', 'media', 'manifest', 'other']);
export interface NetworkRequestsParams {
	filter?: string;
	resourceType?: string;
	onlyFailed?: boolean;
	includeStatic?: boolean;
	limit?: number;
	clear?: boolean;
}
export class NetworkRequestsTool implements vscode.LanguageModelTool<NetworkRequestsParams> {
	async prepareInvocation() { return prepared('Listing network requests'); }
	async invoke(options: Opts<NetworkRequestsParams>) {
		await BrowserManager.getPage();
		const { filter, resourceType, onlyFailed, includeStatic, limit = 100, clear } = options.input ?? {};
		let items = BrowserManager.getNetworkRequests();
		if (!includeStatic && !resourceType) items = items.filter(r => !STATIC_TYPES.has(r.resourceType));
		if (resourceType) items = items.filter(r => r.resourceType === resourceType);
		if (filter) {
			let re: RegExp | undefined;
			try { re = new RegExp(filter, 'i'); } catch { re = undefined; }
			items = items.filter(r => re ? re.test(r.url) : r.url.includes(filter));
		}
		if (onlyFailed) items = items.filter(r => r.failure || (r.status !== undefined && r.status >= 400));
		const shown = items.slice(-limit);
		if (clear) BrowserManager.clearNetwork();
		if (shown.length === 0) return withData(textResult('No matching network requests.'), []);
		const lines = shown.map(r => `#${r.id} ${r.method} ${r.url} → ${r.failure ? `FAILED (${r.failure})` : r.status ?? 'pending'}${r.duration !== undefined ? ` ${r.duration}ms` : ''} [${r.resourceType}]`);
		const header = items.length > shown.length ? `Showing last ${shown.length} of ${items.length} requests\n` : '';
		return withData(textResult(truncate(header + lines.join('\n') + '\n\nUse explorer_network_request with id=<#> to read a response body.', getMaxOutputChars())), shown);
	}
}

export interface EvaluateParams extends TargetInput { function: string; arg?: unknown; }
export class EvaluateTool implements vscode.LanguageModelTool<EvaluateParams> {
	async prepareInvocation(options: Prep<EvaluateParams>) {
		const ctx = hasTarget(pickTarget(options.input)) ? ` on ${targetLabel(options.input)}` : ' in page';
		const code = (options.input.function ?? '').slice(0, 500);
		return prepared(`Evaluating JavaScript${ctx}`, { title: 'Run JavaScript in the page', message: '```js\n' + code + '\n```' });
	}
	async invoke(options: Opts<EvaluateParams>) {
		if (!isEvaluateAllowed()) {
			throw new ToolError('DISABLED', 'JavaScript evaluation is disabled (webcure.allowEvaluate = false).');
		}
		const page = await BrowserManager.getPage();
		const fnText = options.input.function;
		if (!fnText) throw new ToolError('INVALID_ARGS', 'function is required, e.g. "() => document.title" or "(el) => el.value".');
		const arg = options.input.arg;
		const isFn = /^\s*(async\s+)?(function\b|\(|[\w$]+\s*=>)/.test(fnText);
		const body = isFn ? `return (${fnText})` : `return (() => (${fnText}))`;
		const loc = hasTarget(pickTarget(options.input)) ? await locate(page, options.input) : undefined;
		let out: unknown;
		try {
			if (loc) {
				// Playwright serializes the function source and runs it via CDP, so page CSP doesn't block it.
				out = await loc.evaluate(new Function('el', 'arg', `${body}(el, arg);`) as any, arg);
			} else {
				out = await page.evaluate(new Function('arg', `${body}(arg);`) as any, arg);
			}
		} catch (e: any) {
			throw new ToolError('INVALID_ARGS', `Evaluation failed: ${e?.message ?? e}`,
				'Pass a function expression like "() => document.title" or "(el) => el.textContent".');
		}
		return withData(textResult(truncate(stringify(out), getMaxOutputChars())), out);
	}
}

// ---------------------------------------------------------------------------
// Waiting
// ---------------------------------------------------------------------------

export interface WaitForParams {
	time?: number;
	text?: string;
	textGone?: string;
	url?: string;
	loadState?: 'load' | 'domcontentloaded' | 'networkidle';
	timeout?: number;
}
export class WaitForTool implements vscode.LanguageModelTool<WaitForParams> {
	async prepareInvocation(options: Prep<WaitForParams>) {
		const i = options.input;
		const what = i.time ? `${i.time}s` : i.text ? `"${i.text}"` : i.textGone ? `"${i.textGone}" to disappear` : i.url ? `URL ${i.url}` : i.loadState ?? '';
		return prepared(`Waiting for ${what}`);
	}
	async invoke(options: Opts<WaitForParams>) {
		const page = await BrowserManager.getPage();
		const { time, text, textGone, url, loadState, timeout = 30000 } = options.input;
		const started = Date.now();
		const elapsed = () => `${Date.now() - started}ms`;
		try {
			if (time) {
				await page.waitForTimeout(Math.min(time, 300) * 1000);
				return textResult(`Waited ${time}s`);
			}
			if (text) {
				await page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout });
				return textResult(`Text appeared after ${elapsed()}: ${text}`);
			}
			if (textGone) {
				await page.getByText(textGone, { exact: false }).first().waitFor({ state: 'hidden', timeout });
				return textResult(`Text disappeared after ${elapsed()}: ${textGone}`);
			}
			if (url) {
				await page.waitForURL(u => u.href.includes(url) || globMatch(url, u.href), { timeout });
				return textResult(`URL matched after ${elapsed()}: ${page.url()}`);
			}
			if (loadState) {
				await page.waitForLoadState(loadState, { timeout });
				return textResult(`Reached ${loadState} after ${elapsed()}`);
			}
		} catch (e: any) {
			if (/Timeout/i.test(e?.message ?? '')) {
				throw new ToolError('TIMEOUT', `Timed out after ${timeout}ms waiting for ${text ?? textGone ?? url ?? loadState}.`);
			}
			throw e;
		}
		throw new ToolError('INVALID_ARGS', 'Nothing to wait for.', 'Pass time, text, textGone, url or loadState.');
	}
}

function globMatch(pattern: string, value: string): boolean {
	if (!pattern.includes('*')) return false;
	const re = new RegExp('^' + pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
	return re.test(value);
}

export interface WaitForElementParams extends TargetInput {
	state?: 'visible' | 'hidden' | 'attached' | 'detached';
}
export class WaitForElementTool implements vscode.LanguageModelTool<WaitForElementParams> {
	async prepareInvocation(options: Prep<WaitForElementParams>) {
		return prepared(`Waiting for ${targetLabel(options.input)} to be ${options.input.state ?? 'visible'}`);
	}
	async invoke(options: Opts<WaitForElementParams>) {
		const page = await BrowserManager.getPage();
		const { state = 'visible', timeout = 30000 } = options.input;
		const started = Date.now();
		const t = requireTarget(options.input);
		const positional = !!(t.toLeftOf || t.toRightOf || t.above || t.below || t.near);
		try {
			if (positional) {
				if (state === 'hidden' || state === 'detached') {
					throw new ToolError('INVALID_ARGS', 'Positional filters cannot be combined with state=hidden/detached.', 'Use a ref, selector or text target instead.');
				}
				await resolveTarget(page, t, BrowserManager, { timeout });
			} else {
				const loc = await resolveTarget(page, t, BrowserManager, { mustExist: false });
				await loc.waitFor({ state, timeout });
			}
		} catch (e: any) {
			if (e instanceof ToolError && e.code !== 'NOT_FOUND') throw e;
			if (e instanceof ToolError || /Timeout/i.test(e?.message ?? '')) {
				throw new ToolError('TIMEOUT', `Timed out after ${timeout}ms waiting for ${targetLabel(options.input)} to be ${state}.`);
			}
			throw e;
		}
		return textResult(`✓ ${targetLabel(options.input)} is ${state} (after ${Date.now() - started}ms)`);
	}
}

// ---------------------------------------------------------------------------
// Helium-style find + interact
// ---------------------------------------------------------------------------

const INTERACTIVE_SELECTOR = 'input:not([type="hidden"]), textarea, button, a[href], select, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="combobox"], [role="menuitem"], [role="tab"], [role="switch"], [onclick]';

async function describeElement(loc: Locator): Promise<string> {
	const info = await loc.evaluate((el: Element) => {
		const e = el as HTMLElement & { value?: string; type?: string };
		return {
			tag: el.tagName.toLowerCase(),
			type: el.getAttribute('type') || '',
			id: el.id || '',
			name: el.getAttribute('name') || '',
			role: el.getAttribute('role') || '',
			aria: el.getAttribute('aria-label') || '',
			placeholder: el.getAttribute('placeholder') || '',
			text: (e.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60),
			value: typeof e.value === 'string' && e.type !== 'password' ? e.value.slice(0, 40) : '',
			disabled: (e as any).disabled === true || el.getAttribute('aria-disabled') === 'true',
		};
	});
	const box = await loc.boundingBox().catch(() => null);
	const visible = await loc.isVisible().catch(() => false);
	let d = `<${info.tag}${info.type ? ` type="${info.type}"` : ''}${info.id ? ` id="${info.id}"` : ''}${info.name ? ` name="${info.name}"` : ''}${info.role ? ` role="${info.role}"` : ''}>`;
	if (info.aria) d += ` aria-label="${info.aria}"`;
	if (info.placeholder) d += ` placeholder="${info.placeholder}"`;
	if (info.text) d += ` "${info.text}"`;
	if (info.value) d += ` value="${info.value}"`;
	if (info.disabled) d += ' (disabled)';
	if (!visible) d += ' (hidden)';
	if (box) d += ` @(${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)})`;
	return d;
}

export interface FindParams extends TargetInput { index?: number; limit?: number; }
export class FindTool implements vscode.LanguageModelTool<FindParams> {
	async prepareInvocation(options: Prep<FindParams>) { return prepared(`Finding ${describeTarget(pickTarget(options.input))}`); }
	async invoke(options: Opts<FindParams>) {
		const page = await BrowserManager.getPage();
		const { limit = 10, index } = options.input;
		const t = pickTarget(options.input);
		delete t.nth;
		delete t.index;
		if (!hasTarget(t)) t.selector = INTERACTIVE_SELECTOR;
		const matches = await resolveAll(page, t, BrowserManager, { timeout: options.input.timeout ?? 3000, limit: Math.max(limit, (index ?? 0) + 1) });
		if (matches.length === 0) {
			throw new ToolError('NOT_FOUND', `No elements match ${describeTarget(t)}.`, 'Try a shorter text, exact=false, role/label targeting, or explorer_snapshot.');
		}
		const selected = index !== undefined ? [matches[index]].filter(Boolean) : matches.slice(0, limit);
		if (selected.length === 0) throw new ToolError('NOT_FOUND', `Only ${matches.length} match(es); index ${index} requested.`);
		const lines: string[] = [`Found ${matches.length}${matches.length >= Math.max(limit, (index ?? 0) + 1) ? '+' : ''} element(s) matching ${describeTarget(t)}:`];
		const data: { ref: string; description: string }[] = [];
		for (const loc of selected) {
			const ref = BrowserManager.registerLocator(loc);
			const desc = await describeElement(loc).catch(() => '(detached)');
			lines.push(`  [ref=${ref}] ${desc}`);
			data.push({ ref, description: desc });
		}
		lines.push(`\nUse ref="${data[0].ref}" with explorer_click / explorer_type / explorer_interact.`);
		return withData(textResult(lines.join('\n')), data);
	}
}

export type InteractAction = 'click' | 'dblclick' | 'rightclick' | 'type' | 'fill' | 'append' | 'hover' | 'clear' | 'select'
	| 'focus' | 'blur' | 'check' | 'uncheck' | 'press' | 'scrollIntoView';
export interface InteractParams extends TargetInput { action: InteractAction; value?: string; waitAfter?: WaitAfter; }
export class InteractTool implements vscode.LanguageModelTool<InteractParams> {
	async prepareInvocation(options: Prep<InteractParams>) {
		const { action, value } = options.input;
		const t = targetLabel(options.input);
		const readOnly = action === 'hover' || action === 'focus' || action === 'scrollIntoView';
		const msg = `${action} on ${t}${value && action !== 'type' && action !== 'fill' ? ` (${value})` : ''}`;
		return readOnly ? prepared(msg) : prepared(msg, { title: `Interact: ${action}`, message: `**Action:** ${action}\n\n**Target:** ${t}` });
	}
	async invoke(options: Opts<InteractParams>) {
		const page = await BrowserManager.getPage();
		const { action, value } = options.input;
		const loc = await locate(page, options.input);
		const needValue = () => {
			if (value === undefined || value === null || value === '') {
				throw new ToolError('INVALID_ARGS', `action "${action}" requires value.`);
			}
			return String(value);
		};
		let msg: string;
		const { dialogNote } = await withDialogCapture(async () => {
			switch (action) {
				case 'click': await loc.click(); msg = 'Clicked'; break;
				case 'dblclick': await loc.dblclick(); msg = 'Double-clicked'; break;
				case 'rightclick': await loc.click({ button: 'right' }); msg = 'Right-clicked'; break;
				case 'type':
				case 'fill': await loc.fill(needValue()); msg = `Typed ${needValue().length} character(s) into`; break;
				case 'append': await loc.focus(); await loc.pressSequentially(needValue()); msg = 'Appended text to'; break;
				case 'hover': await loc.hover(); msg = 'Hovered'; break;
				case 'clear': await loc.clear(); msg = 'Cleared'; break;
				case 'select': await selectInDropdown(page, loc, [needValue()], 10000); msg = `Selected "${value}" in`; break;
				case 'focus': await loc.focus(); msg = 'Focused'; break;
				case 'blur': await loc.blur(); msg = 'Blurred'; break;
				case 'check': await loc.check(); msg = 'Checked'; break;
				case 'uncheck': await loc.uncheck(); msg = 'Unchecked'; break;
				case 'press': await loc.press(needValue()); msg = `Pressed ${value} on`; break;
				case 'scrollIntoView': await loc.scrollIntoViewIfNeeded(); msg = 'Scrolled to'; break;
				default:
					throw new ToolError('INVALID_ARGS', `Unknown action "${action}".`,
						'Use click, dblclick, rightclick, type, append, hover, clear, select, focus, blur, check, uncheck, press, scrollIntoView.');
			}
		});
		await waitAfter(page, options.input.waitAfter);
		return textResult(`${msg!} ${targetLabel(options.input)}${dialogNote}`);
	}
}
