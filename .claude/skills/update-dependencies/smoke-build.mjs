#!/usr/bin/env node
/**
 * Browser smoke test of the shipped artifact in `build/`, for dependency updates.
 *
 * Unit and component tests never load the built bundle, so they miss the failures a
 * dependency bump typically causes: a Tailwind/Vite change that ships an unstyled page, a
 * worker or wasm chunk that fails to load, a Plotly change that stops charts rendering, or
 * a new runtime request that breaks the privacy promise in README §1.
 *
 * It serves `build/` itself, the adapter output that Publish Dist packages and Deploy Pages
 * uploads. `vite preview` would not do: SvelteKit's preview serves the intermediate
 * `.svelte-kit/output`, so missing or broken adapter output would pass unseen.
 *
 * Run it after each build, with the same `RETIREMENT_HOSTING` the build used:
 *
 *   pnpm run build && node .claude/skills/update-dependencies/smoke-build.mjs
 *   pnpm run build:root && RETIREMENT_HOSTING=root node .claude/skills/update-dependencies/smoke-build.mjs
 *
 * Checks, in order:
 * 1. `build/` contains the generated Wasm engine and no file names a map-tile host (README §1).
 * 2. The page loads under the hosting base path with styles applied.
 * 3. The automatic startup run finishes. Then the simulation count is changed, Calculate is
 *    clicked, and the status must report results for the new count. That count is set only
 *    when a run succeeds, so charts left over from the startup run cannot satisfy it. No
 *    error box may be shown, and the forecast chart must be drawn.
 * 4. Throughout: no uncaught page error or console error, no request to another origin
 *    (pages and workers, exact origin match), no WebSocket at all,
 *    and no cookie.
 */
import { createServer } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { chromium } from 'playwright';

const hosting = process.env.RETIREMENT_HOSTING ?? 'subpath';
if (hosting !== 'subpath' && hosting !== 'root') {
	throw new Error('RETIREMENT_HOSTING must be subpath or root');
}
const base = hosting === 'root' ? '/' : '/retirement/';
const buildDir = resolve('build');
const port = Number(process.env.SMOKE_PORT ?? 4319);
const origin = `http://localhost:${port}`;
const tileHosts = /api\.mapbox|tile\.openstreetmap|basemaps\.cartocdn|openmaptiles/;
const freshCount = 25_000; // differs from the startup run's 20,000
const failures = [];

const types = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript',
	'.mjs': 'text/javascript',
	'.css': 'text/css',
	'.json': 'application/json',
	'.wasm': 'application/wasm',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.woff2': 'font/woff2',
	'.txt': 'text/plain; charset=utf-8'
};

async function* walk(dir) {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) yield* walk(path);
		else yield path;
	}
}

/** Static file server over `build/` mounted at `base`, like GitHub Pages: no fallbacks. */
const server = createServer(async (req, res) => {
	try {
		const { pathname } = new URL(req.url ?? '/', origin);
		if (!pathname.startsWith(base) && pathname !== base.slice(0, -1)) throw 404;
		let file = resolve(buildDir, '.' + decodeURIComponent(pathname.slice(base.length - 1)));
		if (file !== buildDir && !file.startsWith(buildDir + sep)) throw 404;
		if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
		const body = await readFile(file).catch(() => {
			throw 404;
		});
		res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
		res.end(body);
	} catch (e) {
		res.writeHead(e === 404 ? 404 : 500).end();
	}
});

let browser;
try {
	const engineWasm = await readFile('rust-engine/pkg/rust_engine_bg.wasm');
	let foundEngineWasm = false;
	let scanned = 0;
	for await (const file of walk(buildDir)) {
		const contents = await readFile(file);
		if (tileHosts.test(contents.toString('latin1'))) failures.push(`map-tile host in ${file}`);
		if (extname(file) === '.wasm' && contents.equals(engineWasm)) foundEngineWasm = true;
		scanned++;
	}
	if (!scanned) throw new Error(`${buildDir} is empty`);
	if (!foundEngineWasm) throw new Error(`${buildDir} does not contain the generated Wasm engine`);

	await new Promise((ok, fail) => server.once('error', fail).listen(port, 'localhost', ok));

	browser = await chromium.launch();
	const context = await browser.newContext();
	const page = await context.newPage();
	page.on('pageerror', (e) => failures.push(`page error: ${e.message}`));
	page.on('console', (msg) => {
		if (msg.type() === 'error') failures.push(`console error: ${msg.text()}`);
	});
	// Compare parsed origins exactly: a prefix test would let http://localhost:43190 pass as
	// http://localhost:4319. The context listener also sees requests made by workers.
	context.on('request', (req) => {
		const url = new URL(req.url());
		if (url.protocol === 'data:' || url.protocol === 'blob:') return;
		if (url.origin !== origin) failures.push(`off-origin request: ${url.href}`);
	});
	// WebSockets raise no `request` event. The app has no backend, so any socket is a failure.
	page.on('websocket', (ws) => failures.push(`WebSocket opened: ${ws.url()}`));

	const response = await page.goto(`${origin}${base}`, { waitUntil: 'networkidle' });
	if (!response?.ok()) throw new Error(`${base} answered ${response?.status()}`);
	await page
		.getByRole('heading', { level: 2, name: 'FIRE Retirement Plan Stress Test' })
		.waitFor({ timeout: 15_000 });

	const fontFamily = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
	if (!/Inter/.test(fontFamily)) {
		failures.push(`styles not applied: body font-family is "${fontFamily}"`);
	}

	const errorBox = page.locator('.error');
	const status = page.locator('.status-banner');
	const describeError = async () =>
		(await errorBox.count()) ? `; error shown: "${await errorBox.first().innerText()}"` : '';
	const waitForStatus = async (text, what) => {
		try {
			await status.getByText(text).waitFor({ timeout: 180_000 });
		} catch {
			throw new Error(`${what} did not complete${await describeError()}`);
		}
	};

	await waitForStatus('Results Up to Date', 'startup run');

	const simulations = status.getByRole('textbox', { name: 'Simulations' });
	await simulations.fill(String(freshCount));
	await simulations.press('Tab'); // commits the value through its change handler
	const calculate = status.getByRole('button', { name: 'Calculate', exact: true });
	await calculate.waitFor();
	if (!(await calculate.isEnabled()))
		throw new Error('Calculate stayed disabled after an input change');
	await calculate.click();
	// fmtNum groups thousands with an apostrophe (25'000); accept any single separator.
	await waitForStatus(/Showing results for 25\D?000 simulations/, 'Calculate run');

	if (await errorBox.count()) failures.push(`error shown after run${await describeError()}`);
	await page
		.locator('.chart-card-main .js-plotly-plot .main-svg')
		.filter({ visible: true })
		.first()
		.waitFor({ timeout: 30_000 })
		.catch(() => failures.push('forecast chart not drawn'));

	const cookies = await context.cookies();
	if (cookies.length) failures.push(`cookies set: ${cookies.map((c) => c.name).join(', ')}`);

	console.log(`smoke ${base}: ${scanned} files scanned, fresh ${freshCount}-path run rendered`);
} catch (e) {
	failures.push(`smoke aborted: ${e instanceof Error ? e.message : e}`);
} finally {
	await browser?.close();
	server.close();
}

if (failures.length) {
	console.error(`smoke FAILED:\n- ${failures.join('\n- ')}`);
	process.exit(1);
}
console.log('smoke OK');
