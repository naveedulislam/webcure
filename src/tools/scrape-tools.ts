// ---------------------------------------------------------------------------
// WebCure -- Scraping tools (menu structure and page content)
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserManager } from '../browserManager';
import { textPart, result } from '../core/errors';
import { getActiveProfile } from '../profiles';


// ============================================================================
// SCRAPING TOOLS: Specialized tools for extracting navigation maps and page content
// ============================================================================

/**
 * explorer_scrape_menu - Extract hierarchical menu/navigation structure from the page
 * Designed for MUI-based sidebars and similar navigation patterns
 */
export interface ScrapeMenuParams {
	menuSelector?: string;      // CSS selector for menu items (default: [class*="MenuItem_level3Text"])
	containerSelector?: string; // CSS selector for the menu container (default: nav, [role="navigation"], .sidebar)
	expanderSelector?: string;  // CSS selector for expand/collapse buttons
	expandTimeout?: number;     // Timeout in ms for menu expansion (default: 2000)
	maxDepth?: number;          // Maximum depth to traverse (default: 5)
	includeUrls?: boolean;      // Whether to extract URLs/hrefs (default: true)
	outputPath?: string;        // Optional file path to save JSON output
}

export class ScrapeMenuTool implements vscode.LanguageModelTool<ScrapeMenuParams> {
	async prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<ScrapeMenuParams>) {
		const selector = options.input.menuSelector || getActiveProfile(BrowserManager.getExistingPage()?.url()).menuItemSelector;
		return { invocationMessage: `Scraping menu structure using selector: ${selector}` };
	}

	async invoke(options: vscode.LanguageModelToolInvocationOptions<ScrapeMenuParams>) {
		const page = await BrowserManager.getPage();
		const profile = getActiveProfile(page.url());
		const defaultMenuSelector = profile.menuItemSelector;
		const {
			menuSelector = defaultMenuSelector,
			containerSelector = 'nav, [role="navigation"], .sidebar, [class*="sidebar"], [class*="Sidebar"], aside, [data-testid*="menu"], [class*="Drawer"], body',
			expanderSelector = '[class*="expand"], [class*="chevron"], [aria-expanded], .MuiCollapse-root, [class*="arrow"]',
			expandTimeout = 2000,
			maxDepth = 5,
			includeUrls = true
		} = options.input;

		try {
			// Inject the menu scraping script
			const menuData = await page.evaluate(async ({ menuSelector, defaultMenuSelector, containerSelector, expanderSelector, expandTimeout, maxDepth, includeUrls }: any) => {
				const errors: Array<{item: string, error: string, path: string}> = [];
				
				// Helper: sleep
				const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

				// Strategy 1: DOM-based hierarchy (ul/li nesting) - works for traditional HTML menus
				const scrapeByDOMStructure = (container: Element): any[] => {
					const result: any[] = [];
					
					// Find top-level list items or menu sections
					const topLevelLists = container.querySelectorAll(':scope > ul, :scope > ol, :scope > div > ul, :scope > div > ol');
					
					if (topLevelLists.length > 0) {
						// Traditional nested list structure
						for (const list of Array.from(topLevelLists)) {
							const items = scrapeList(list as Element, 0);
							result.push(...items);
						}
					} else {
						// Try finding links grouped by headers
						const sections = findSectionsByHeaders(container);
						result.push(...sections);
					}
					
					return result;
				};
				
				// Recursively scrape nested ul/li structure
				const scrapeList = (list: Element, depth: number): any[] => {
					if (depth > maxDepth) return [];
					const items: any[] = [];
					
					// Get direct child li elements
					const listItems = list.querySelectorAll(':scope > li');
					
					for (const li of Array.from(listItems)) {
						// Find the link or text for this item
						const link = li.querySelector(':scope > a, :scope > span > a, :scope > div > a');
						const textEl = link || li.querySelector(':scope > span, :scope > div') || li;
						
						// Get text - prefer direct text content, exclude nested items
						let name = '';
						if (link) {
							name = link.textContent?.trim() || '';
						} else {
							// Get only direct text, not from nested lists
							const clone = li.cloneNode(true) as Element;
							const nestedLists = clone.querySelectorAll('ul, ol');
							nestedLists.forEach(nl => nl.remove());
							name = clone.textContent?.trim() || '';
						}
						
						if (!name) continue;
						
						const item: any = {
							name,
							url: includeUrls && link ? (link as HTMLAnchorElement).getAttribute('href') || undefined : undefined,
							children: []
						};
						
						// Look for nested ul/ol
						const nestedList = li.querySelector(':scope > ul, :scope > ol, :scope > div > ul, :scope > div > ol');
						if (nestedList) {
							item.children = scrapeList(nestedList as Element, depth + 1);
						}
						
						items.push(item);
					}
					
					return items;
				};
				
				// Find sections by looking for header patterns (for sites without proper nesting)
				const findSectionsByHeaders = (container: Element): any[] => {
					const result: any[] = [];
					
					// Look for links that appear to be category headers (e.g., all caps, bold, larger)
					const allLinks = container.querySelectorAll('a[href]');
					const linkArray = Array.from(allLinks);
					
					// Group by parent container to detect hierarchy
					const parentMap = new Map<Element, {header: Element | null, items: Element[]}>();
					
					for (const link of linkArray) {
						// Find the nearest list container or section
						const listParent = link.closest('ul, ol, div[class*="menu"], div[class*="nav"]');
						if (!listParent) continue;
						
						if (!parentMap.has(listParent)) {
							parentMap.set(listParent, { header: null, items: [] });
						}
						
						const group = parentMap.get(listParent)!;
						
						// Check if this looks like a header (all caps, or class suggests it)
						const text = link.textContent?.trim() || '';
						const isHeader = /^[A-Z\s&]+$/.test(text) && text.length > 2 && text.length < 50;
						
						if (isHeader && !group.header) {
							group.header = link;
						} else {
							group.items.push(link);
						}
					}
					
					// Convert groups to menu items
					for (const [parent, group] of parentMap) {
						if (group.header) {
							const headerLink = group.header as HTMLAnchorElement;
							const item: any = {
								name: headerLink.textContent?.trim() || '',
								url: includeUrls ? headerLink.getAttribute('href') || undefined : undefined,
								children: group.items.map(link => ({
									name: (link as HTMLAnchorElement).textContent?.trim() || '',
									url: includeUrls ? (link as HTMLAnchorElement).getAttribute('href') || undefined : undefined,
									children: []
								})).filter(i => i.name)
							};
							if (item.name) result.push(item);
						}
					}
					
					return result;
				};

				// Strategy 2: Generic class-based hierarchy detection
				// Works by analyzing the DOM to auto-detect level patterns
				const scrapeByClassLevels = (container: Element, selector: string): any[] => {
					const items = Array.from(container.querySelectorAll(selector)) as Element[];
					if (items.length === 0) return [];
					
					const result: any[] = [];
					const stack: { item: any; level: number }[] = [];
					const processedTexts = new Set<string>();
					
					// ============================================
					// STEP 1: Auto-detect the hierarchy pattern
					// ============================================
					
					// Analyze all items to detect patterns
					const classAnalysis = items.map(item => {
						const className = (item as HTMLElement).className || '';
						const classTokens = className.split(/\s+/).filter(c => c);
						const computedStyle = window.getComputedStyle(item as HTMLElement);
						const depth = getElementDepth(item, container);
						const paddingLeft = parseFloat(computedStyle.paddingLeft) || 0;
						const marginLeft = parseFloat(computedStyle.marginLeft) || 0;
						const indent = paddingLeft + marginLeft;
						const fontSize = parseFloat(computedStyle.fontSize) || 14;
						
						return {
							element: item,
							className,
							classTokens,
							depth,
							indent,
							fontSize,
							text: item.textContent?.trim() || ''
						};
					});
					
					// Helper to get DOM depth relative to container
					function getElementDepth(el: Element, container: Element): number {
						let depth = 0;
						let current = el.parentElement;
						while (current && current !== container) {
							depth++;
							current = current.parentElement;
						}
						return depth;
					}
					
					// ============================================
					// STEP 2: Determine level detection method
					// ============================================
					
					type LevelDetector = (item: Element, analysis: typeof classAnalysis[0]) => number;
					let detectLevel: LevelDetector;
					let detectionMethod = 'unknown';
					let maxLevel = 2; // Default max depth
					
					// Method A: Explicit level classes (level0, level1, level-2, etc.)
					const hasExplicitLevels = classAnalysis.some(a => 
						a.classTokens.some(c => /^level[-_]?\d+$/i.test(c))
					);
					
					// Method B: Saviynt-style pattern (MenuItem_level3Label, false, jss*)
					const hasSaviyntPattern = classAnalysis.some(a => 
						a.classTokens.some(c => c.includes('MenuItem_level')) ||
						(a.classTokens.includes('false') && a.classTokens.some(c => /^jss\d+$/.test(c)))
					);
					
					// Method C: Indentation-based (padding/margin varies by level)
					const indentValues = [...new Set(classAnalysis.map(a => Math.round(a.indent / 10) * 10))].sort((a, b) => a - b);
					const hasIndentLevels = indentValues.length >= 2 && indentValues[indentValues.length - 1] - indentValues[0] >= 15;
					
					// Method D: DOM depth-based (nested deeper = higher level)
					const depthValues = [...new Set(classAnalysis.map(a => a.depth))].sort((a, b) => a - b);
					const hasDepthLevels = depthValues.length >= 2;
					
					// Method E: Font size hierarchy (larger = parent)
					const fontSizes = [...new Set(classAnalysis.map(a => Math.round(a.fontSize)))].sort((a, b) => b - a);
					const hasFontHierarchy = fontSizes.length >= 2 && fontSizes[0] - fontSizes[fontSizes.length - 1] >= 2;
					
					// Method F: aria-level attribute
					const hasAriaLevels = classAnalysis.some(a => 
						a.element.hasAttribute('aria-level') || 
						a.element.closest('[aria-level]') !== null
					);
					
					// Choose the best detection method
					if (hasAriaLevels) {
						detectionMethod = 'aria-level';
						detectLevel = (item, analysis) => {
							const ariaLevel = item.getAttribute('aria-level') || 
								item.closest('[aria-level]')?.getAttribute('aria-level');
							return ariaLevel ? parseInt(ariaLevel, 10) - 1 : 0; // aria-level is 1-based
						};
					} else if (hasExplicitLevels) {
						detectionMethod = 'explicit-class';
						detectLevel = (item, analysis) => {
							const levelClass = analysis.classTokens.find(c => /^level[-_]?\d+$/i.test(c));
							if (levelClass) {
								const match = levelClass.match(/\d+/);
								return match ? parseInt(match[0], 10) : 0;
							}
							return 0;
						};
					} else if (hasSaviyntPattern) {
						detectionMethod = 'saviynt-pattern';
						detectLevel = (item, analysis) => {
							const hasLabelClass = analysis.classTokens.some(c => c.includes('MenuItem_level') && c.includes('Label'));
							const hasFalseClass = analysis.classTokens.includes('false');
							const hasJssClass = analysis.classTokens.some(c => /^jss\d+$/.test(c));
							
							if (hasLabelClass) return 2;        // Leaf item
							if (hasFalseClass) return 0;        // Top level
							if (hasJssClass) return 1;          // Category
							return 0;
						};
					} else if (hasIndentLevels) {
						detectionMethod = 'indentation';
						const indentStep = indentValues.length > 1 ? indentValues[1] - indentValues[0] : 20;
						const baseIndent = indentValues[0];
						maxLevel = Math.max(2, indentValues.length - 1);
						detectLevel = (item, analysis) => {
							return Math.min(maxLevel, Math.round((analysis.indent - baseIndent) / Math.max(indentStep, 10)));
						};
					} else if (hasDepthLevels) {
						detectionMethod = 'dom-depth';
						const baseDepth = depthValues[0];
						maxLevel = Math.max(2, depthValues.length - 1);
						detectLevel = (item, analysis) => {
							return Math.min(maxLevel, analysis.depth - baseDepth);
						};
					} else if (hasFontHierarchy) {
						detectionMethod = 'font-size';
						detectLevel = (item, analysis) => {
							const idx = fontSizes.indexOf(Math.round(analysis.fontSize));
							return idx >= 0 ? idx : 0;
						};
					} else {
						// Fallback: treat all as same level (flat list)
						detectionMethod = 'flat';
						detectLevel = () => 0;
						maxLevel = 0;
					}
					
					// ============================================
					// STEP 3: Filter duplicate text nodes (MUI issue)
					// ============================================
					const filteredItems = classAnalysis.filter(analysis => {
						const parent = analysis.element.parentElement;
						// Skip if parent already contains the same text (nested text wrappers)
						if (parent && parent.textContent?.trim() === analysis.text) {
							// Check if parent is also in our list
							const parentInList = classAnalysis.some(a => a.element === parent);
							if (parentInList) return false;
						}
						return true;
					});
					
					// ============================================
					// STEP 4: Build hierarchy using detected levels
					// ============================================
					for (const analysis of filteredItems) {
						const { element: item, text } = analysis;
						if (!text) continue;
						
						// Skip duplicates
						if (processedTexts.has(text)) continue;
						processedTexts.add(text);
						
						const link = item.closest('a') || item.querySelector('a');
						const level = detectLevel(item, analysis);
						
						const menuItem: any = {
							name: text,
							url: includeUrls && link ? (link as HTMLAnchorElement).getAttribute('href') || undefined : undefined,
							children: []
						};
						
						// Build hierarchy based on levels
						while (stack.length > 0 && stack[stack.length - 1].level >= level) {
							stack.pop();
						}
						
						if (stack.length === 0) {
							result.push(menuItem);
						} else {
							stack[stack.length - 1].item.children.push(menuItem);
						}
						
						// Add to stack if it can have children
						if (level < maxLevel) {
							stack.push({ item: menuItem, level });
						}
					}
					
					// Add detection method to help with debugging
					(result as any).__detectionMethod = detectionMethod;
					
					return result;
				};

				// Try to expand collapsed menus first
				const expandMenus = async () => {
					const expanders = document.querySelectorAll(expanderSelector);
					for (const expander of Array.from(expanders)) {
						const ariaExpanded = expander.getAttribute('aria-expanded');
						if (ariaExpanded === 'false') {
							try {
								(expander as HTMLElement).click();
								await sleep(300);
							} catch (e) {
								// Ignore click errors
							}
						}
					}
					await sleep(500);
				};

				// Expand menus first
				await expandMenus();

				// Find the menu container
				let container = document.querySelector(containerSelector);
				if (!container) {
					const firstMenuItem = document.querySelector(menuSelector);
					if (firstMenuItem) {
						container = firstMenuItem.closest('nav, aside, [role="navigation"]') || 
						            firstMenuItem.parentElement?.parentElement || document.body;
					} else {
						container = document.body;
					}
				}

				// Determine which strategy to use
				let hierarchy: any[] = [];
				let strategyUsed = '';
				let detectionMethod = '';
				
				// Check if custom selector was provided (not default)
				const isCustomSelector = menuSelector !== defaultMenuSelector;
				const muiItems = container?.querySelectorAll(menuSelector) || [];
				
				// Strategy selection:
				// 1. If custom selector provided, use class-based detection (auto-detects pattern)
				// 2. If items found with selector, use class-based detection
				// 3. Otherwise, try DOM structure first, then fallback
				
				if (muiItems.length > 0) {
					// Use intelligent class-based hierarchy detection
					hierarchy = scrapeByClassLevels(container!, menuSelector);
					detectionMethod = (hierarchy as any).__detectionMethod || 'auto';
					delete (hierarchy as any).__detectionMethod;
					strategyUsed = `class-levels (${detectionMethod})`;
				} else {
					// Use DOM structure for traditional HTML
					hierarchy = scrapeByDOMStructure(container!);
					strategyUsed = 'dom-structure';
					detectionMethod = 'semantic-html';
				}
				
				// If nothing found, try broader selectors
				if (hierarchy.length === 0) {
					const broadSelectors = [
						'nav a, [role="navigation"] a',
						'.sidebar a, aside a',
						'[class*="menu"] a, [class*="Menu"] a',
						'[class*="nav"] a, [class*="Nav"] a'
					];
					
					for (const selector of broadSelectors) {
						const broadItems = container?.querySelectorAll(selector);
						if (broadItems && broadItems.length > 0) {
							hierarchy = scrapeByClassLevels(container!, selector);
							detectionMethod = (hierarchy as any).__detectionMethod || 'broad-search';
							delete (hierarchy as any).__detectionMethod;
							strategyUsed = `broad-search (${detectionMethod})`;
							if (hierarchy.length > 0) break;
						}
					}
				}

				
                // Deduplicate menu items to remove duplicates
                const deduplicateHierarchy = (items: any[]): any[] => {
                    const seen = new Set<string>();
                    const deduplicated: any[] = [];
                    
                    for (const item of items) {
                        // Create unique key based on name and url (or just name if no url)
                        const key = item.url ? `${item.name}|${item.url}` : item.name;
                        
                        if (!seen.has(key)) {
                            seen.add(key);
                            // Recursively deduplicate children
                            const deduplicatedItem = {
                                ...item,
                                children: item.children ? deduplicateHierarchy(item.children) : []
                            };
                            deduplicated.push(deduplicatedItem);
                        }
                    }
                    
                    return deduplicated;
                };

                // Apply deduplication to the hierarchy
                hierarchy = deduplicateHierarchy(hierarchy);

				// Count items
				const countItems = (items: any[]): { total: number; leaves: number } => {
					let total = 0;
					let leaves = 0;
					for (const item of items) {
						total++;
						if (item.children.length === 0) {
							leaves++;
						} else {
							const sub = countItems(item.children);
							total += sub.total;
							leaves += sub.leaves;
						}
					}
					return { total, leaves };
				};
				
				const counts = countItems(hierarchy);

				return {
					menu: hierarchy,
					stats: {
						totalItems: counts.total,
						categoryItems: counts.total - counts.leaves,
						leafItems: counts.leaves,
						containerFound: !!container,
						strategyUsed,
						menuSelector,
						timestamp: new Date().toISOString()
					},
					errors
				};
			}, { menuSelector, defaultMenuSelector, containerSelector, expanderSelector, expandTimeout, maxDepth, includeUrls });

			// Format output
			const output = JSON.stringify(menuData, null, 2);
			
			// Summary
			const stats = menuData.stats;
			let summary = `## Menu Scraping Complete\n\n`;
			summary += `- **Total Items:** ${stats.totalItems}\n`;
			summary += `- **Categories:** ${stats.categoryItems}\n`;
			summary += `- **Leaf Items:** ${stats.leafItems}\n`;
			summary += `- **Container Found:** ${stats.containerFound}\n`;
			summary += `- **Strategy Used:** ${stats.strategyUsed}\n\n`;
			
			if (menuData.errors && menuData.errors.length > 0) {
				summary += `### Errors (${menuData.errors.length})\n`;
				for (const err of menuData.errors) {
					summary += `- ${err.item}: ${err.error}\n`;
				}
				summary += '\n';
			}
			
			summary += `### JSON Output\n\`\`\`json\n${output}\n\`\`\``;
			
			// Save to file if outputPath provided
			if (options.input.outputPath) {
				const out = options.input.outputPath.trim();
				fs.mkdirSync(path.dirname(out), { recursive: true });
				fs.writeFileSync(out, output, 'utf8');
				summary += `\n\n**Saved to:** ${out}`;
			}
			
			return result([textPart(summary)]);
		} catch (error: any) {
			throw new Error(`Error scraping menu: ${error.message}`);
		}
	}
}

/**
 * explorer_scrape_page - Extract structured page content (forms, tables, filters)
 * Returns JSON schema-compliant data for forms, tables, and filter panels
 */
export interface ScrapePageParams {
	includeFormFields?: boolean;  // Extract form fields (default: true)
	includeTables?: boolean;      // Extract data tables (default: true)
	includeFilters?: boolean;     // Extract filter panels (default: true)
	maxTableRows?: number;        // Max table rows to sample (default: 10)
	formSelector?: string;        // Custom form selector (default: form, [role="form"])
	tableSelector?: string;       // Custom table selector (default: table, [role="grid"])
	outputPath?: string;          // Optional file path to save JSON output
}

export class ScrapePageTool implements vscode.LanguageModelTool<ScrapePageParams> {
	async prepareInvocation(options: vscode.LanguageModelToolInvocationPrepareOptions<ScrapePageParams>) {
		const types: string[] = [];
		if (options.input.includeFormFields !== false) types.push('forms');
		if (options.input.includeTables !== false) types.push('tables');
		if (options.input.includeFilters !== false) types.push('filters');
		
		return { invocationMessage: `Scraping page content: ${types.join(', ')}` };
	}

	async invoke(options: vscode.LanguageModelToolInvocationOptions<ScrapePageParams>) {
		const page = await BrowserManager.getPage();
		const {
			includeFormFields = true,
			includeTables = true,
			includeFilters = true,
			maxTableRows = 10,
			formSelector = 'form, [role="form"], .form, [class*="form"]',
			tableSelector = 'table, [role="grid"], .table, [class*="table"], [class*="DataGrid"]'
		} = options.input;

		try {
			const pageData = await page.evaluate(({ includeFormFields, includeTables, includeFilters, maxTableRows, formSelector, tableSelector }: any) => {
				interface FormField {
					label: string;
					type: string;
					id?: string;
					name?: string;
					placeholder?: string;
					required: boolean;
					options?: string[];
					value?: string;
				}

				interface FormSection {
					type: 'form_section';
					heading?: string;
					fields: FormField[];
				}

				interface DataTable {
					type: 'data_table';
					heading?: string;
					columns: string[];
					rowCount: number;
					sampleRows?: string[][];
				}

				interface FilterPanel {
					type: 'filter_panel';
					filters: Array<{
						label: string;
						type: string;
						options?: string[];
					}>;
				}

				interface PageContent {
					pageTitle: string;
					url: string;
					type: 'form' | 'table' | 'dashboard' | 'mixed';
					components: Array<FormSection | DataTable | FilterPanel>;
				}

				// Helper to get associated label for an input
				const getLabel = (input: Element): string => {
					// Check for aria-label
					const ariaLabel = input.getAttribute('aria-label');
					if (ariaLabel) return ariaLabel;
					
					// Check for associated label element
					const id = input.getAttribute('id');
					if (id) {
						const label = document.querySelector(`label[for="${CSS.escape(id)}"]`);
						if (label) return label.textContent?.trim() || '';
					}
					
					// Check for parent label
					const parentLabel = input.closest('label');
					if (parentLabel) {
						const labelText = parentLabel.textContent?.replace(input.textContent || '', '').trim();
						if (labelText) return labelText;
					}
					
					// Check for preceding label sibling
					const prevSibling = input.previousElementSibling;
					if (prevSibling?.tagName === 'LABEL') {
						return prevSibling.textContent?.trim() || '';
					}
					
					// Check for placeholder
					const placeholder = input.getAttribute('placeholder');
					if (placeholder) return placeholder;
					
					// Check for name attribute
					const name = input.getAttribute('name');
					if (name) return name.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').trim();
					
					return '';
				};

				// Helper to determine input type
				const getInputType = (input: Element): string => {
					const tagName = input.tagName.toLowerCase();
					if (tagName === 'select') return 'dropdown';
					if (tagName === 'textarea') return 'textarea';
					
					const type = input.getAttribute('type') || 'text';
					const typeMap: {[key: string]: string} = {
						'text': 'text',
						'email': 'email',
						'password': 'password',
						'number': 'number',
						'tel': 'phone',
						'date': 'date',
						'datetime-local': 'datetime',
						'time': 'time',
						'checkbox': 'checkbox',
						'radio': 'radio',
						'file': 'file',
						'search': 'search',
						'url': 'url'
					};
					return typeMap[type] || type;
				};

				// Extract form fields
				const extractForms = (): FormSection[] => {
					if (!includeFormFields) return [];
					
					const sections: FormSection[] = [];
					const forms = document.querySelectorAll(formSelector);
					
					// If no forms found, look for input fields directly
					const inputs: Element[] = forms.length > 0 
						? Array.from(forms).flatMap(f => Array.from(f.querySelectorAll('input, select, textarea')))
						: Array.from(document.querySelectorAll('input:not([type="hidden"]), select, textarea'));
					
					if (inputs.length === 0) return [];
					
					const fields: FormField[] = [];
					
					for (const input of inputs) {
						const inputEl = input as Element;
						const type = getInputType(inputEl);
						if (type === 'hidden') continue;
						
						const field: FormField = {
							label: getLabel(inputEl),
							type,
							id: inputEl.getAttribute('id') || undefined,
							name: inputEl.getAttribute('name') || undefined,
							placeholder: inputEl.getAttribute('placeholder') || undefined,
							required: inputEl.hasAttribute('required') || inputEl.getAttribute('aria-required') === 'true'
						};
						
						// Get options for select/dropdown
						if (inputEl.tagName.toLowerCase() === 'select') {
							const options = Array.from(inputEl.querySelectorAll('option'))
								.map((opt: Element) => (opt as HTMLElement).textContent?.trim() || '')
								.filter(text => text);
							if (options.length > 0) field.options = options;
						}
						
						// Get current value (not for password)
						if (type !== 'password') {
							const value = (inputEl as HTMLInputElement).value;
							if (value) field.value = value;
						}
						
						fields.push(field);
					}
					
					if (fields.length > 0) {
						// Try to find a heading for the form
						const formContainer = forms[0] || (inputs[0] as Element)?.closest('section, article, div[class*="card"], div[class*="panel"]');
						const heading = formContainer?.querySelector('h1, h2, h3, h4, legend')?.textContent?.trim();
						
						sections.push({
							type: 'form_section',
							heading: heading || undefined,
							fields
						});
					}
					
					return sections;
				};

				// Extract data tables
				const extractTables = (): DataTable[] => {
					if (!includeTables) return [];
					
					const tables: DataTable[] = [];
					const tableElements = document.querySelectorAll(tableSelector);
					
					for (const table of Array.from(tableElements)) {
						// Get columns from thead or first row
						const headerRow = table.querySelector('thead tr, tr:first-child');
						const columns = headerRow 
							? Array.from(headerRow.querySelectorAll('th, td')).map((cell) => (cell as HTMLElement).textContent?.trim() || '')
							: [];
						
						// Get row count
						const rows = table.querySelectorAll('tbody tr, tr:not(:first-child)');
						const rowCount = rows.length;
						
						// Sample some rows
						const sampleRows: string[][] = [];
						for (let i = 0; i < Math.min(rowCount, maxTableRows); i++) {
							const row = rows[i];
							const cells = Array.from(row.querySelectorAll('td, th'))
								.map((cell) => (cell as HTMLElement).textContent?.trim().substring(0, 50) || '');
							sampleRows.push(cells);
						}
						
						// Try to find table heading
						const tableContainer = table.closest('section, article, div[class*="card"], div[class*="panel"]');
						const heading = tableContainer?.querySelector('h1, h2, h3, h4, caption')?.textContent?.trim();
						
						if (columns.length > 0 || rowCount > 0) {
							tables.push({
								type: 'data_table',
								heading: heading || undefined,
								columns: columns.filter(c => c),
								rowCount,
								sampleRows: sampleRows.length > 0 ? sampleRows : undefined
							});
						}
					}
					
					return tables;
				};

				// Extract filter panels
				const extractFilters = (): FilterPanel[] => {
					if (!includeFilters) return [];
					
					const filters: FilterPanel[] = [];
					
					// Look for common filter patterns
					const filterContainers = document.querySelectorAll(
						'[class*="filter"], [class*="Filter"], [role="search"], form[class*="search"], .search-form'
					);
					
					for (const container of Array.from(filterContainers)) {
						const filterItems: FilterPanel['filters'] = [];
						
						// Find checkboxes (often used in filters)
						const checkboxGroups = container.querySelectorAll('input[type="checkbox"]');
						if (checkboxGroups.length > 0) {
							const groupedByName = new Map<string, string[]>();
							for (const cb of Array.from(checkboxGroups)) {
								const label = getLabel(cb);
								const name = cb.getAttribute('name') || 'options';
								if (!groupedByName.has(name)) groupedByName.set(name, []);
								if (label) groupedByName.get(name)!.push(label);
							}
							
							for (const [name, options] of groupedByName) {
								filterItems.push({
									label: name.replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').trim(),
									type: 'checkbox_group',
									options
								});
							}
						}
						
						// Find select dropdowns
						const selects = container.querySelectorAll('select');
						for (const select of Array.from(selects)) {
							const label = getLabel(select);
							const options = Array.from(select.querySelectorAll('option'))
								.map(opt => opt.textContent?.trim() || '')
								.filter(text => text);
							
							filterItems.push({
								label: label || select.getAttribute('name') || 'Filter',
								type: 'dropdown',
								options
							});
						}
						
						// Find text search inputs
						const searchInputs = container.querySelectorAll('input[type="search"], input[type="text"]');
						for (const input of Array.from(searchInputs)) {
							const label = getLabel(input);
							filterItems.push({
								label: label || 'Search',
								type: 'search'
							});
						}
						
						if (filterItems.length > 0) {
							filters.push({
								type: 'filter_panel',
								filters: filterItems
							});
						}
					}
					
					return filters;
				};

				// Determine page type
				const determinePageType = (forms: FormSection[], tables: DataTable[]): PageContent['type'] => {
					const hasForm = forms.length > 0 && forms.some(f => f.fields.length > 2);
					const hasTable = tables.length > 0 && tables.some(t => t.rowCount > 0);
					
					if (hasForm && hasTable) return 'mixed';
					if (hasForm) return 'form';
					if (hasTable) return 'table';
					return 'dashboard';
				};

				// Build the result
				const forms = extractForms();
				const tables = extractTables();
				const filters = extractFilters();
				
				const pageContent: PageContent = {
					pageTitle: document.title,
					url: window.location.href,
					type: determinePageType(forms, tables),
					components: [...forms, ...tables, ...filters]
				};
				
				return pageContent;
			}, { includeFormFields, includeTables, includeFilters, maxTableRows, formSelector, tableSelector });

			// Format output
			const output = JSON.stringify(pageData, null, 2);
			
			// Summary
			let summary = `## Page Content Scraping Complete\n\n`;
			summary += `- **Page Title:** ${pageData.pageTitle}\n`;
			summary += `- **URL:** ${pageData.url}\n`;
			summary += `- **Page Type:** ${pageData.type}\n`;
			summary += `- **Components Found:** ${pageData.components.length}\n\n`;
			
			// Component breakdown
			const formSections = pageData.components.filter((c: any) => c.type === 'form_section');
			const dataTables = pageData.components.filter((c: any) => c.type === 'data_table');
			const filterPanels = pageData.components.filter((c: any) => c.type === 'filter_panel');
			
			if (formSections.length > 0) {
				const totalFields = formSections.reduce((acc: number, f: any) => acc + f.fields.length, 0);
				summary += `### Forms: ${formSections.length} section(s), ${totalFields} field(s)\n`;
			}
			if (dataTables.length > 0) {
				const totalRows = dataTables.reduce((acc: number, t: any) => acc + t.rowCount, 0);
				summary += `### Tables: ${dataTables.length} table(s), ${totalRows} row(s)\n`;
			}
			if (filterPanels.length > 0) {
				const totalFilters = filterPanels.reduce((acc: number, f: any) => acc + f.filters.length, 0);
				summary += `### Filters: ${filterPanels.length} panel(s), ${totalFilters} filter(s)\n`;
			}
			
			summary += `\n### JSON Output\n\`\`\`json\n${output}\n\`\`\``;
			
			// Save to file if outputPath provided
			if (options.input.outputPath) {
				const out = options.input.outputPath.trim();
				fs.mkdirSync(path.dirname(out), { recursive: true });
				fs.writeFileSync(out, output, 'utf8');
				summary += `\n\n**Saved to:** ${out}`;
			}
			
			return result([textPart(summary)]);
		} catch (error: any) {
			throw new Error(`Error scraping page content: ${error.message}`);
		}
	}
}
