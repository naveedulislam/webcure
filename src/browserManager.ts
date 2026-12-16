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

import { chromium, Browser, BrowserContext, Page, LaunchOptions, Request, Response, Locator, Download, BrowserContextOptions } from 'playwright-core';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { getBrowserSettings, getDownloadsDir } from './core/settings';
import { RefResolver } from './core/targeting';

export interface DialogInfo {
	type: string;
	message: string;
	defaultValue: string;
	handled: boolean;
	response?: 'accepted' | 'dismissed';
}

export interface ConsoleEntry { type: string; text: string; time: number; url?: string; }

export interface NetworkEntry {
	id: number;
	url: string;
	method: string;
	resourceType: string;
	status?: number;
	statusText?: string;
	failure?: string;
	startTime: number;
	duration?: number;
}

export interface DownloadEntry {
	id: number;
	url: string;
	suggestedFilename: string;
	path?: string;
	state: 'in_progress' | 'completed' | 'failed';
	error?: string;
	time: number;
}

const MAX_CONSOLE = 500;
const MAX_NETWORK = 1000;
const MAX_RESPONSES = 200;

function pushBounded<T>(arr: T[], item: T, max: number) {
	arr.push(item);
	if (arr.length > max) arr.splice(0, arr.length - max);
}

class BrowserManagerImpl implements RefResolver {
	private browser: Browser | undefined;
	private context: BrowserContext | undefined;
	private page: Page | undefined;
	private launching: Promise<Page> | undefined;
	private consoleBuffer: ConsoleEntry[] = [];
	private networkBuffer: NetworkEntry[] = [];
	private requestIds = new WeakMap<Request, number>();
	private responses = new Map<number, Response>();
	private networkCounter = 0;
	private lastDialogInfo: DialogInfo | undefined;
	private nextDialogAction: { accept: boolean; promptText?: string } | undefined;
	private downloads: DownloadEntry[] = [];
	private downloadCounter = 0;
	private downloadWaiters: ((d: DownloadEntry) => void)[] = [];
	private wiredPages = new WeakSet<Page>();
	private pageListeners: ((page: Page) => void)[] = [];
	private artifactsDir: string | undefined;

	// Refs created by explorer_find (w1, w2, …). Snapshot refs (e1, f1e2) resolve via aria-ref.
	private elementRefs = new Map<string, Locator>();
	private refCounter = 0;

	/** Returns the existing page if it's open, or undefined. Never launches a browser. */
	getExistingPage(): Page | undefined {
		if (this.page && !this.page.isClosed()) {
			return this.page;
		}
		// Active page closed but other tabs remain: fall back to the last open one.
		const pages = this.context?.pages().filter(p => !p.isClosed()) ?? [];
		if (pages.length > 0) {
			this.page = pages[pages.length - 1];
			return this.page;
		}
		return undefined;
	}

	isRunning(): boolean {
		return !!this.getExistingPage();
	}

	async getPage(): Promise<Page> {
		const existing = this.getExistingPage();
		if (existing) return existing;
		if (this.launching) return this.launching;
		this.launching = this.launch().finally(() => { this.launching = undefined; });
		return this.launching;
	}

	private async launch(contextOverrides: BrowserContextOptions = {}): Promise<Page> {
		await this.dispose();
		const s = getBrowserSettings();
		const args = ['--no-first-run', '--no-default-browser-check', ...s.args];
		const channel = s.channel === 'chromium' ? undefined : s.channel;
		const contextOptions: BrowserContextOptions = {
			viewport: s.viewport,
			acceptDownloads: true,
			...contextOverrides,
		};

		if (s.userDataDir) {
			// Persistent profile: SSO cookies survive restarts.
			fs.mkdirSync(s.userDataDir, { recursive: true });
			this.context = await chromium.launchPersistentContext(s.userDataDir, {
				channel, headless: s.headless, args, ...contextOptions,
			});
			this.browser = this.context.browser() ?? undefined;
		} else {
			const launchOptions: LaunchOptions = { channel, headless: s.headless, args };
			this.browser = await chromium.launch(launchOptions);
			this.context = await this.browser.newContext(contextOptions);
		}

		const ctx = this.context;
		ctx.setDefaultTimeout(s.actionTimeout);
		this.browser?.on('disconnected', () => this.resetState());
		ctx.on('close', () => { if (this.context === ctx) this.resetState(); });
		ctx.on('page', (p: Page) => {
			this.wirePageEvents(p);
			if (getBrowserSettings().followPopups) {
				this.page = p;
			}
		});

		this.page = ctx.pages()[0] ?? await ctx.newPage();
		this.consoleBuffer = [];
		this.networkBuffer = [];
		this.responses.clear();
		for (const p of ctx.pages()) this.wirePageEvents(p);
		this.emitState(true);
		return this.page;
	}

	/** Relaunch with a fresh context (e.g. to load a saved storageState). Keeps the current URL if requested. */
	async relaunch(contextOverrides: BrowserContextOptions = {}, url?: string): Promise<Page> {
		const page = await this.launch(contextOverrides);
		if (url && url !== 'about:blank') {
			await page.goto(url, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
		}
		return page;
	}

	private resetState() {
		const wasOpen = !!this.context;
		this.page = undefined;
		this.context = undefined;
		this.browser = undefined;
		this.clearElementRefs();
		if (wasOpen) this.emitState(false);
	}

	private stateListeners: ((open: boolean) => void)[] = [];

	/** Notified when the browser opens (true) or closes/disconnects (false). */
	onStateChange(listener: (open: boolean) => void): () => void {
		this.stateListeners.push(listener);
		return () => { this.stateListeners = this.stateListeners.filter(l => l !== listener); };
	}

	private emitState(open: boolean) {
		for (const l of this.stateListeners) {
			try { l(open); } catch { /* listener errors must not break the browser */ }
		}
	}

	/** Register a callback for every page (existing and future). Used by the step recorder. */
	onPage(listener: (page: Page) => void): () => void {
		this.pageListeners.push(listener);
		return () => { this.pageListeners = this.pageListeners.filter(l => l !== listener); };
	}

	private wirePageEvents(page: Page) {
		if (this.wiredPages.has(page)) return;
		this.wiredPages.add(page);

		page.on('framenavigated', frame => {
			if (frame === page.mainFrame() && page === this.page) this.clearElementRefs();
		});
		page.on('close', () => {
			if (this.page === page) {
				this.page = undefined;
				this.getExistingPage();
			}
		});
		page.on('console', msg => {
			try { pushBounded(this.consoleBuffer, { type: msg.type(), text: msg.text(), time: Date.now(), url: page.url() }, MAX_CONSOLE); } catch { }
		});
		page.on('pageerror', err => {
			pushBounded(this.consoleBuffer, { type: 'pageerror', text: err.message, time: Date.now(), url: page.url() }, MAX_CONSOLE);
		});
		page.on('dialog', async (dialog) => {
			this.lastDialogInfo = {
				type: dialog.type(),
				message: dialog.message(),
				defaultValue: dialog.defaultValue(),
				handled: false,
			};
			const action = this.nextDialogAction;
			this.nextDialogAction = undefined;
			try {
				if (action) {
					if (action.accept) {
						await dialog.accept(action.promptText);
						this.lastDialogInfo.response = 'accepted';
					} else {
						await dialog.dismiss();
						this.lastDialogInfo.response = 'dismissed';
					}
				} else if (dialog.type() === 'alert' || dialog.type() === 'beforeunload') {
					await dialog.accept();
					this.lastDialogInfo.response = 'accepted';
				} else {
					await dialog.dismiss();
					this.lastDialogInfo.response = 'dismissed';
				}
			} catch { /* dialog may already be handled by the recorder */ }
			this.lastDialogInfo.handled = true;
		});
		page.on('request', (req: Request) => {
			try {
				const id = ++this.networkCounter;
				this.requestIds.set(req, id);
				pushBounded(this.networkBuffer, {
					id, url: req.url(), method: req.method(), resourceType: req.resourceType(), startTime: Date.now(),
				}, MAX_NETWORK);
			} catch { }
		});
		page.on('response', (res: Response) => {
			try {
				const id = this.requestIds.get(res.request());
				const entry = id !== undefined ? this.networkBuffer.find(e => e.id === id) : undefined;
				if (entry) {
					entry.status = res.status();
					entry.statusText = res.statusText();
					entry.duration = Date.now() - entry.startTime;
					this.responses.set(entry.id, res);
					if (this.responses.size > MAX_RESPONSES) {
						const oldest = this.responses.keys().next().value;
						if (oldest !== undefined) this.responses.delete(oldest);
					}
				}
			} catch { }
		});
		page.on('requestfailed', (req: Request) => {
			const id = this.requestIds.get(req);
			const entry = id !== undefined ? this.networkBuffer.find(e => e.id === id) : undefined;
			if (entry) {
				entry.failure = req.failure()?.errorText ?? 'failed';
				entry.duration = Date.now() - entry.startTime;
			}
		});
		page.on('download', (download) => { void this.handleDownload(download); });

		for (const l of this.pageListeners) {
			try { l(page); } catch { }
		}
	}

	private async handleDownload(download: Download) {
		const entry: DownloadEntry = {
			id: ++this.downloadCounter,
			url: download.url(),
			suggestedFilename: download.suggestedFilename(),
			state: 'in_progress',
			time: Date.now(),
		};
		this.downloads.push(entry);
		try {
			const dir = getDownloadsDir();
			fs.mkdirSync(dir, { recursive: true });
			let target = path.join(dir, entry.suggestedFilename);
			if (fs.existsSync(target)) {
				const ext = path.extname(entry.suggestedFilename);
				target = path.join(dir, `${path.basename(entry.suggestedFilename, ext)}-${Date.now()}${ext}`);
			}
			await download.saveAs(target);
			entry.path = target;
			entry.state = 'completed';
		} catch (error: any) {
			const fallback = await download.path().catch(() => null);
			if (fallback) {
				entry.path = fallback;
				entry.state = 'completed';
			} else {
				entry.state = 'failed';
				entry.error = error?.message ?? String(error);
			}
		}
		const waiters = this.downloadWaiters;
		this.downloadWaiters = [];
		waiters.forEach(w => w(entry));
	}

	// ---- Console / network ------------------------------------------------

	getConsoleMessages(onlyErrors?: boolean): ConsoleEntry[] {
		return this.consoleBuffer.filter(m => (onlyErrors ? (m.type === 'error' || m.type === 'pageerror') : true));
	}

	clearConsole() { this.consoleBuffer = []; }

	getNetworkRequests(): NetworkEntry[] {
		return this.networkBuffer.slice();
	}

	clearNetwork() { this.networkBuffer = []; this.responses.clear(); }

	getResponse(id: number): Response | undefined {
		return this.responses.get(id);
	}

	// ---- Dialogs ------------------------------------------------------------

	getLastDialogInfo(): DialogInfo | undefined {
		return this.lastDialogInfo;
	}

	pickDialogInfo(): DialogInfo | undefined {
		const d = this.lastDialogInfo;
		this.lastDialogInfo = undefined;
		return d;
	}

	/** Pre-configure how the next dialog should be handled. Call BEFORE the triggering action. */
	setNextDialogAction(accept: boolean, promptText?: string): void {
		this.nextDialogAction = { accept, promptText };
	}

	// ---- Downloads ----------------------------------------------------------

	getLastDownloadPath(): string | undefined {
		const last = this.downloads[this.downloads.length - 1];
		return last?.path;
	}

	listDownloads(): DownloadEntry[] {
		return this.downloads.slice();
	}

	/** Resolve with the next completed/failed download, or the latest one newer than `since`. */
	waitForDownload(timeoutMs: number, since = 0): Promise<DownloadEntry> {
		const recent = this.downloads.filter(d => d.time >= since && d.state !== 'in_progress');
		if (recent.length > 0) return Promise.resolve(recent[recent.length - 1]);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.downloadWaiters = this.downloadWaiters.filter(w => w !== waiter);
				reject(new Error(`No download completed within ${timeoutMs}ms`));
			}, timeoutMs);
			const waiter = (d: DownloadEntry) => { clearTimeout(timer); resolve(d); };
			this.downloadWaiters.push(waiter);
		});
	}

	// ---- Artifacts ----------------------------------------------------------

	setArtifactsDir(dir: string | undefined) { this.artifactsDir = dir; }

	/** Directory for screenshots/PDFs/traces (`.webcure/artifacts` when the bridge is active). */
	getArtifactsDir(): string {
		const dir = this.artifactsDir ?? path.join(os.tmpdir(), 'webcure-artifacts');
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		return dir;
	}

	// ---- Tabs ---------------------------------------------------------------

	getContext(): BrowserContext | undefined { return this.context; }

	async listTabs(): Promise<{ index: number; url: string; title: string; active: boolean }[]> {
		const ctx = this.context ?? (await this.getPage()).context();
		const pages = ctx.pages();
		const list: { index: number; url: string; title: string; active: boolean }[] = [];
		for (let i = 0; i < pages.length; i++) {
			const p = pages[i];
			list.push({ index: i + 1, url: p.url(), title: await p.title().catch(() => ''), active: p === this.page });
		}
		return list;
	}

	async newTab(url?: string) {
		const ctx = this.context ?? (await this.getPage()).context();
		const p = await ctx.newPage();
		this.wirePageEvents(p);
		this.page = p;
		this.clearElementRefs();
		if (url) await p.goto(url, { waitUntil: 'domcontentloaded' });
		return p;
	}

	async selectTab(index: number) {
		const ctx = this.context ?? (await this.getPage()).context();
		const pages = ctx.pages();
		const i = Math.max(0, Math.min(index - 1, pages.length - 1));
		this.page = pages[i];
		this.wirePageEvents(this.page);
		this.clearElementRefs();
		await this.page.bringToFront().catch(() => undefined);
		return this.page;
	}

	setActivePage(page: Page) {
		this.wirePageEvents(page);
		if (this.page !== page) this.clearElementRefs();
		this.page = page;
	}

	async ensureViewport(width?: number, height?: number) {
		const page = await this.getPage();
		if (width && height) {
			await page.setViewportSize({ width, height });
		}
	}

	// ---- Element refs -------------------------------------------------------

	registerLocator(locator: Locator): string {
		this.refCounter++;
		const ref = `w${this.refCounter}`;
		this.elementRefs.set(ref, locator);
		return ref;
	}

	getRefLocator(ref: string): Locator | undefined {
		return this.elementRefs.get(ref);
	}

	clearElementRefs() {
		this.elementRefs.clear();
		this.refCounter = 0;
	}

	async dispose() {
		const { page, context, browser } = this;
		this.resetState();
		try { await page?.close(); } catch { }
		try { await context?.close(); } catch { }
		try { await browser?.close(); } catch { }
	}
}

export const BrowserManager = new BrowserManagerImpl();
