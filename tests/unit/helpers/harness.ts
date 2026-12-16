// Tiny async test harness shared by the v1.1 unit tests (no framework dependency).
type Fn = () => unknown | Promise<unknown>;
const queue: { name: string; fn: Fn; group: string }[] = [];
let group = '';

export function describe(name: string, fn: () => void) { group = name; fn(); group = ''; }
export function it(name: string, fn: Fn) { queue.push({ name, fn, group }); }

export async function run(): Promise<void> {
    let pass = 0, fail = 0, last = '';
    const failures: string[] = [];
    for (const t of queue) {
        if (t.group !== last) { console.log(`\n  ${t.group}`); last = t.group; }
        try {
            await t.fn();
            pass++;
            console.log(`    \x1b[32m✓\x1b[0m ${t.name}`);
        } catch (e: any) {
            fail++;
            failures.push(`${t.group} › ${t.name}: ${e?.message ?? e}`);
            console.log(`    \x1b[31m✗\x1b[0m ${t.name}\n      ${e?.message ?? e}`);
        }
    }
    console.log(`\n  ${pass} passing, ${fail} failing`);
    if (fail) { failures.forEach(f => console.log(`  - ${f}`)); process.exitCode = 1; }
}
