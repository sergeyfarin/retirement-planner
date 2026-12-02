#!/usr/bin/env node
/**
 * Browser smoke test of the production bundle in `build/`, for dependency updates.
 *
 * Unit and component tests never load the built bundle, so they miss the failures a
 * dependency bump typically causes: a Tailwind/Vite change that ships an unstyled page, a
 * worker or wasm chunk that fails to load, a Plotly change that stops charts rendering, or
 * a new runtime request that breaks the privacy promise in README §1.
 *
 * Run it against each build, with the same `RETIREMENT_HOSTING` the build used, since
 * `vite preview` takes its base path from `vite.config.ts` exactly as the build does:
 *
 *   pnpm run build && node .claude/skills/update-dependencies/smoke-preview.mjs
 *   pnpm run build:root && RETIREMENT_HOSTING=root node .claude/skills/update-dependencies/smoke-preview.mjs
 *
 * It starts `vite preview`, opens the page in headless Chromium, clicks Calculate and waits
 * for the charts, then fails on: an uncaught page error or console error, a request to any
 * origin but the preview server, a cookie, unapplied styles, or no rendered chart.
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

const port = Number(process.env.SMOKE_PORT ?? 4319);
const origin = `http://localhost:${port}`;
const base = process.env.RETIREMENT_HOSTING === 'root' ? '/' : '/retirement/';
const failures = [];

const server = spawn('pnpm', ['exec', 'vite', 'preview', '--port', String(port), '--strictPort'], {
	stdio: ['ignore', 'pipe', 'pipe'],
	detached: true
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));
const stopServer = () => {
	try {
		process.kill(-server.pid, 'SIGTERM');
	} catch {
		// already gone
	}
};

let browser;
try {
	const deadline = Date.now() + 30_000;
	for (;;) {
		try {
			if ((await fetch(`${origin}${base}`)).ok) break;
		} catch {
			// not listening yet
		}
		if (Date.now() > deadline) throw new Error(`preview server did not start:\n${serverLog}`);
		await sleep(250);
	}

	browser = await chromium.launch();
	const context = await browser.newContext();
	const page = await context.newPage();
	page.on('pageerror', (e) => failures.push(`page error: ${e.message}`));
	page.on('console', (msg) => {
		if (msg.type() === 'error') failures.push(`console error: ${msg.text()}`);
	});
	page.on('request', (req) => {
		const url = req.url();
		if (!url.startsWith(origin) && !url.startsWith('data:') && !url.startsWith('blob:')) {
			failures.push(`off-origin request: ${url}`);
		}
	});

	await page.goto(`${origin}${base}`, { waitUntil: 'networkidle' });
	await page
		.getByRole('heading', { level: 2, name: 'FIRE Retirement Plan Stress Test' })
		.waitFor({ timeout: 15_000 });

	const fontFamily = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
	if (!/Inter/.test(fontFamily)) {
		failures.push(`styles not applied: body font-family is "${fontFamily}"`);
	}

	const calculate = page.getByRole('button', { name: 'Calculate', exact: true });
	await calculate.waitFor({ timeout: 15_000 });
	if (await calculate.isEnabled()) await calculate.click();
	await page
		.locator('.js-plotly-plot .main-svg')
		.filter({ visible: true })
		.first()
		.waitFor({ timeout: 120_000 });
	await page
		.getByRole('button', { name: 'Running…' })
		.waitFor({ state: 'detached', timeout: 120_000 });
	const plots = await page.locator('.js-plotly-plot').count();
	if (plots < 1) failures.push('no Plotly chart rendered');

	const cookies = await context.cookies();
	if (cookies.length) failures.push(`cookies set: ${cookies.map((c) => c.name).join(', ')}`);

	console.log(`smoke ${base}: ${plots} chart(s) rendered, body font "${fontFamily}"`);
} catch (e) {
	failures.push(`smoke aborted: ${e instanceof Error ? e.message : e}`);
} finally {
	await browser?.close();
	stopServer();
}

if (failures.length) {
	console.error(`smoke FAILED:\n- ${failures.join('\n- ')}`);
	process.exit(1);
}
console.log('smoke OK');
