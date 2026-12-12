import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWorldRegion, fetchRegionCpi } from './import-retirement-market-data.mjs';

afterEach(() => vi.unstubAllGlobals());

const fxFeeds = {
	EXGEUS: ['1971-01', '2001-12', 4],
	EXUSEU: ['1999-01', '2026-01', 1.95583 / 4],
	EXUSUK: ['1971-01', '2026-01', 2.4],
	EXJPUS: ['1971-01', '2026-01', 180],
	EXHKUS: ['1981-01', '2026-01', 5.7]
};

function stubWorldFeeds(months, missingSeries, missingMonth) {
	vi.stubGlobal('fetch', async (input) => {
		const url = new URL(input);
		if (url.hostname === 'stooq.com') {
			return new Response(
				['Date,Open,High,Low,Close', ...months.map((month) => `${month}-28,100,100,100,100`)].join(
					'\n'
				)
			);
		}
		const series = url.searchParams.get('id');
		const [start, end, rate] = fxFeeds[series] ?? [months[0], months.at(-1), 3];
		const rows = months
			.filter((month) => month >= start && month <= end)
			.map(
				(month) => `${month}-01,${series === missingSeries && month === missingMonth ? '.' : rate}`
			);
		return new Response(['observation_date,value', ...rows].join('\n'));
	});
}

describe('World equity conversion', () => {
	it.each([
		['EXJPUS', ['2025-12', '2026-01'], '2026-01', 'EXJPUS'],
		['EXHKUS', ['2025-12', '2026-01'], '2025-12', 'EXHKUS'],
		['EXUSUK', ['2025-12', '2026-01'], '2026-01', 'EXUSUK'],
		['EXUSEU', ['2025-12', '2026-01'], '2026-01', 'EXGEUS/EXUSEU'],
		['EXGEUS', ['1998-12', '1999-01'], '1998-12', 'EXGEUS/EXUSEU']
	])('rejects a missing %s observation', async (series, months, missingMonth, source) => {
		stubWorldFeeds(months, series, missingMonth);
		await expect(buildWorldRegion()).rejects.toThrow(
			`Missing or invalid World FX rate for ${missingMonth} (FRED ${source})`
		);
	});

	it('uses a historical estimate on one side of the first observed yen rate', async () => {
		stubWorldFeeds(['1970-12', '1971-01']);
		const { rows } = await buildWorldRegion();
		expect(rows).toHaveLength(1);
		expect(rows[0].month).toBe('1971-01');
		// With flat local prices, the yen doubles in USD and the Japan weight is 15%.
		// The EUR leg also includes the 40%-weighted CAC dividend adjustment.
		const cacDividend = 1.03 ** (1 / 12) - 1;
		expect(rows[0].equityClose).toBeCloseTo(100 * (1.15 + 0.15 * 0.4 * cacDividend), 9);
	});
});

describe('UK CPI continuation', () => {
	function stubUkCpiFeeds(onsResponse) {
		vi.stubGlobal('fetch', async (input) =>
			new URL(input).hostname === 'www.ons.gov.uk'
				? onsResponse
				: new Response('observation_date,value\n2025-03-01,136.1\n')
		);
	}

	it.each([
		['<html>', 'returned invalid JSON'],
		['{"observations":[]}', 'expected a months array'],
		['{"months":[{}]}', 'invalid monthly observation']
	])('names the ONS series for malformed response %s', async (body, detail) => {
		stubUkCpiFeeds(new Response(body));
		await expect(fetchRegionCpi('GBP')).rejects.toThrow(new RegExp(`ONS D7BT UK CPI.*${detail}`));
	});

	it('keeps the ONS month-to-month change at the splice', async () => {
		stubUkCpiFeeds(
			Response.json({
				months: [
					{ date: '2025 MAR', value: '136.5' },
					{ date: '2025 APR', value: '138.2' }
				]
			})
		);
		const { series } = await fetchRegionCpi('GBP');
		expect(series.get('2025-03')).toBe(136.1);
		expect(series.get('2025-04') / series.get('2025-03')).toBeCloseTo(138.2 / 136.5, 12);
	});
});
