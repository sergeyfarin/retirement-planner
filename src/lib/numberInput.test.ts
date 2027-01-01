import { describe, expect, it } from 'vitest';
import { parseLocalizedDecimal, parseLocalizedNumber, parseLocalizedPercent } from './numberInput';

describe('parseLocalizedNumber', () => {
	it.each([
		['3,5', 3.5],
		['120.000', 120000],
		["120'000,50", 120000.5],
		['1,234.56', 1234.56],
		['1.234,56', 1234.56],
		['0.015', 0.015],
		['-2 500', -2500]
	])('parses %s without changing its magnitude', (entered, expected) => {
		expect(parseLocalizedNumber(entered)).toBe(expected);
	});

	it.each(['', 'hello', '1..2', '1,23,45', '12a'])('rejects invalid input: %s', (entered) => {
		expect(parseLocalizedNumber(entered)).toBeNull();
	});
});

describe('parseLocalizedDecimal', () => {
	it.each([
		['3.125', 3.125],
		['3,125', 3.125],
		['-1.125', -1.125],
		['4.500', 4.5],
		['0.125', 0.125],
		['6,5', 6.5],
		['62', 62],
		['1,234.5', 1234.5]
	])('reads a single separator in %s as the decimal separator', (entered, expected) => {
		expect(parseLocalizedDecimal(entered)).toBe(expected);
	});

	it.each(['', '1..2', '3.125%'])('rejects invalid input: %s', (entered) => {
		expect(parseLocalizedDecimal(entered)).toBeNull();
	});
});

describe('parseLocalizedPercent', () => {
	it.each([
		['3.125', 3.125],
		['2,375%', 2.375],
		['0.5%', 0.5],
		['15 %', 15],
		['15\u00a0%', 15]
	])('parses %s into percentage points', (entered, expected) => {
		expect(parseLocalizedPercent(entered)).toBe(expected);
	});

	it.each(['', '%', '5%%', '%5'])('rejects invalid input: %s', (entered) => {
		expect(parseLocalizedPercent(entered)).toBeNull();
	});
});
