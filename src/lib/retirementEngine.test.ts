import { describe, expect, it } from 'vitest';
import {
	blendPortfolioMetrics,
	buildCurrentConditionsMetrics,
	buildHistoricalAnnualInflation,
	buildPortfolioHistoricalMonthlySeries,
	createRandomSource,
	estimateRealReturnShape,
	summarizeSeriesDistribution,
	type HistoricalMarketDataset
} from './calculations';
import {
	annualizePostRetirementGrowthFactors,
	buildCashflowArrays,
	buildSequenceRiskSummary,
	monthlyTargetsForAnnualMoments,
	drawCornishFisherScore,
	evaluatePath,
	findRequiredCapitalAtMonth,
	incomeAtAge,
	isAlreadyRetired,
	runMonteCarloSimulation,
	spendingAtAge,
	validateSimulationInputs,
	type IncomeSource,
	type RetirementInput,
	type SpendingPeriod
} from './retirementEngine';
import init, { run_monte_carlo } from 'rust-engine';
import { readFileSync } from 'fs';
import { join } from 'path';

let wasmReady = false;
async function ensureWasm() {
	if (!wasmReady) {
		const wasmBuffer = readFileSync(
			join(process.cwd(), 'rust-engine', 'pkg', 'rust_engine_bg.wasm')
		);
		await init({ module_or_path: wasmBuffer });
		wasmReady = true;
	}
}

function sampleMoments(values: number[]): {
	mean: number;
	std: number;
	skewness: number;
	kurtosis: number;
} {
	const n = values.length;
	const mean = values.reduce((sum, value) => sum + value, 0) / n;
	const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / n;
	const std = Math.sqrt(Math.max(variance, 0));

	if (std <= 1e-12) {
		return { mean, std: 0, skewness: 0, kurtosis: 3 };
	}

	const m3 = values.reduce((sum, value) => sum + (value - mean) ** 3, 0) / n;
	const m4 = values.reduce((sum, value) => sum + (value - mean) ** 4, 0) / n;
	return {
		mean,
		std,
		skewness: m3 / std ** 3,
		kurtosis: m4 / std ** 4
	};
}

describe('retirementEngine cashflow boundaries', () => {
	const spendingPeriods: SpendingPeriod[] = [
		{
			id: 's1',
			label: 'Living',
			fromAge: 35,
			toAge: 40,
			yearlyAmount: 12000,
			inflationAdjusted: true
		},
		{
			id: 's2',
			label: 'Nominal',
			fromAge: 36,
			toAge: 37,
			yearlyAmount: 12000,
			inflationAdjusted: false
		}
	];
	const incomeSources: IncomeSource[] = [
		{
			id: 'i1',
			label: 'Salary',
			fromAge: 35,
			toAge: 36,
			yearlyAmount: 24000,
			inflationAdjusted: true
		},
		{
			id: 'i2',
			label: 'Nominal income',
			fromAge: 36,
			toAge: 37,
			yearlyAmount: 12000,
			inflationAdjusted: false
		}
	];

	it('treats fromAge as inclusive and toAge as exclusive for spendingAtAge', () => {
		expect(spendingAtAge(34.99, spendingPeriods)).toBe(0);
		expect(spendingAtAge(35, spendingPeriods)).toBe(12000);
		expect(spendingAtAge(39.999, spendingPeriods)).toBe(12000);
		expect(spendingAtAge(40, spendingPeriods)).toBe(0);
	});

	it('applies inflation index only to non-inflation-adjusted income', () => {
		expect(incomeAtAge(35.5, incomeSources, 1.5)).toBeCloseTo(24000, 8);
		expect(incomeAtAge(36.1, incomeSources, 2)).toBeCloseTo(6000, 8);
	});

	it('builds deterministic monthly flows and lump sums', () => {
		const input: RetirementInput = {
			currentAge: 35,
			retirementAge: 40,
			simulateUntilAge: 37,
			currentSavings: 100000,
			meanReturn: 0.06,
			returnVariability: 0.15,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: -0.1,
			inflationMean: 0.02,
			inflationVariability: 0.01,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			safeWithdrawalRate: 0.04,
			simulations: 500,
			regimeModel: {
				stayGrowth: 0.9,
				stayCrisis: 0.7,
				growthMean: 0.08,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.22
			}
		};

		const { monthlyNetFlow, lumpSumByMonth } = buildCashflowArrays(
			input,
			[
				{
					id: 's',
					label: 'Living',
					fromAge: 35,
					toAge: 37,
					yearlyAmount: 12000,
					inflationAdjusted: true
				}
			],
			[
				{
					id: 'i',
					label: 'Salary',
					fromAge: 35,
					toAge: 36,
					yearlyAmount: 24000,
					inflationAdjusted: true
				}
			],
			[{ id: 'l1', label: 'Bonus', age: 35.5, amount: 1200 }],
			24
		);

		expect(monthlyNetFlow[0]).toBeCloseTo(1000, 8);
		expect(monthlyNetFlow[13]).toBeCloseTo(-1000, 8);
		expect(lumpSumByMonth[6]).toBeCloseTo(1200, 8);
		expect(lumpSumByMonth[5]).toBeCloseTo(0, 8);
	});
});

describe('retirementEngine stochastic helpers', () => {
	describe('drawCornishFisherScore', () => {
		it('should generate arrays with approximate target moments', () => {
			const rng = createRandomSource(10101);
			const skewness = -1.2;
			const kurtosis = 6;
			const samples = 100000;
			const results: number[] = new Array(samples);
			for (let i = 0; i < samples; i++) {
				results[i] = drawCornishFisherScore(skewness, kurtosis, rng);
			}

			const moments = sampleMoments(results);

			// Cornish Fisher provides an approximation, so exact moments won't be perfectly identical
			// but should be in the proper direction and magnitude
			expect(moments.mean).toBeCloseTo(0, 1);
			expect(moments.std).toBeCloseTo(1, 1);

			// Skewness should be distinctly negative
			expect(moments.skewness).toBeLessThan(-0.5);

			// Kurtosis should be distinctly fat-tailed (> 3)
			expect(moments.kurtosis).toBeGreaterThan(4);
		});
	});
});

describe('parametric calibration pool', () => {
	function parametricInput(seed: number): RetirementInput {
		return {
			simulationMode: 'parametric',
			currentAge: 40,
			retirementAge: 65,
			simulateUntilAge: 70,
			currentSavings: 300_000,
			meanReturn: 0.07,
			returnVariability: 0.15,
			returnSkewness: -0.3,
			returnKurtosis: 4,
			equityBondCorrelation: 0.2,
			inflationMean: 0.02,
			inflationVariability: 0.01,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			safeWithdrawalRate: 0.04,
			simulations: 400,
			seed,
			regimeModel: {
				stayGrowth: 0.88,
				stayCrisis: 0.72,
				growthMean: 0.09,
				growthStd: 0.12,
				crisisMean: -0.08,
				crisisStd: 0.24
			}
		};
	}

	it('targets the shared finite pool to the requested mean and volatility', () => {
		for (const seed of [12_345, 987_654, 5150]) {
			const input = parametricInput(seed);
			const result = runMonteCarloSimulation(input, [], [], [], 360, 300);
			expect(result.stats.returnMoments.arithmeticMean).toBeCloseTo(input.meanReturn, 12);
			expect(result.stats.returnMoments.stdDev).toBeCloseTo(input.returnVariability, 12);
		}
	});

	it.each([7, 21, 42])(
		'keeps long-horizon spread at the requested volatility (seed %i)',
		(seed) => {
			// Independent years: the annualized spread of log wealth equals the log volatility
			// implied by the request at every horizon. Carrying regimes between years used to
			// widen it as the horizon grew, while every annual moment still matched.
			for (const years of [10, 30]) {
				const input = {
					...parametricInput(seed),
					currentSavings: 1_000_000,
					simulateUntilAge: 40 + years,
					inflationMean: 0,
					inflationVariability: 0,
					simulations: 3000
				};
				const months = years * 12;
				const { percentiles } = runMonteCarloSimulation(
					input,
					[],
					[],
					[],
					months,
					months
				).simulation;
				const spread =
					Math.log(percentiles.p90[months - 1] / percentiles.p10[months - 1]) /
					(2 * 1.2816) /
					Math.sqrt(years);
				const requested = Math.sqrt(
					Math.log(1 + (input.returnVariability / (1 + input.meanReturn)) ** 2)
				);
				expect(Math.abs(spread / requested - 1)).toBeLessThan(0.15);
			}
		}
	);

	it('generates a history whose shape does not depend on the seed', () => {
		// Every path draws from this history. At 120 years its kurtosis varied about twofold
		// between seeds, which moved success rates by more than the sampling error.
		const shapes = [1, 2, 3, 4, 5, 6].map(
			(seed) =>
				runMonteCarloSimulation(parametricInput(seed), [], [], [], 12, 12).stats.returnMoments
		);
		const range = (values: number[]) => Math.max(...values) - Math.min(...values);
		expect(range(shapes.map((shape) => shape.skewness))).toBeLessThan(0.15);
		expect(range(shapes.map((shape) => shape.kurtosis))).toBeLessThan(0.6);
	});

	it('does not reweight the calibration pool above the requested return', () => {
		for (const seed of [1, 3, 5]) {
			const input = {
				...parametricInput(seed),
				currentSavings: 1_000_000,
				inflationMean: 0,
				inflationVariability: 0,
				simulations: 600
			};
			const years = input.simulateUntilAge - input.currentAge;
			const result = runMonteCarloSimulation(input, [], [], [], years * 12, years * 12);
			const medianCagr = (result.stats.finalMedian / input.currentSavings) ** (1 / years) - 1;

			// This is deliberately a generated-path assertion. The calibration-pool test above
			// could pass while a mismatched Markov chain sampled the crisis pool too rarely.
			expect(medianCagr).toBeLessThan(input.meanReturn);
			expect(Math.abs(medianCagr - result.stats.returnMoments.geometricMean)).toBeLessThan(0.01);
		}
	});
});

describe('annual net-gain taxation', () => {
	// Regression guard for TODO 0.2: tax must apply annually to net gains, not to every
	// positive month. With a volatile monthly history (+4%/−2% alternating, ~12%/yr
	// pre-tax), upside-only monthly taxation at 15% produced ~3.5–4%/yr of drag; annual
	// net-gain taxation should produce ~1.5–2%/yr. Same seed ⇒ identical return paths,
	// so the drag measurement is exact per-path (the tax code consumes no RNG draws).
	it('produces ~rate×gain drag per year, not the old monthly-upside drag', () => {
		const monthlyPattern: number[] = [];
		for (let i = 0; i < 120; i++) monthlyPattern.push(i % 2 === 0 ? 0.04 : -0.02);

		const baseInput: RetirementInput = {
			currentAge: 35,
			retirementAge: 64,
			simulateUntilAge: 65,
			currentSavings: 1_000_000,
			meanReturn: 0.12,
			returnVariability: 0.1,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: 0,
			inflationMean: 0,
			inflationVariability: 0,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			safeWithdrawalRate: 0.04,
			simulations: 500,
			seed: 4242,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.12,
				growthStd: 0.1,
				crisisMean: -0.1,
				crisisStd: 0.2
			},
			historicalAnnualReturns: undefined,
			historicalMonthlyReturns: monthlyPattern
		};

		const months = (baseInput.simulateUntilAge - baseInput.currentAge) * 12;
		const retireMonth = (baseInput.retirementAge - baseInput.currentAge) * 12;
		const years = months / 12;

		const noTax = runMonteCarloSimulation({ ...baseInput }, [], [], [], months, retireMonth);
		const withTax = runMonteCarloSimulation(
			{ ...baseInput, taxOnGainsPercent: 0.15 },
			[],
			[],
			[],
			months,
			retireMonth
		);

		const medianNoTax = noTax.stats.finalMedian;
		const medianWithTax = withTax.stats.finalMedian;
		expect(medianWithTax).toBeLessThan(medianNoTax);

		const effectiveAnnualDrag = 1 - Math.pow(medianWithTax / medianNoTax, 1 / years);
		expect(effectiveAnnualDrag).toBeGreaterThan(0.008);
		expect(effectiveAnnualDrag).toBeLessThan(0.025);
	});

	it('still applies the configured drag when nominal return only matches inflation', () => {
		const result = evaluatePath(
			{ assetReturns: new Float64Array([0.1]), inflationRates: new Float64Array([0.1]) },
			{
				monthlyRealIncomeFlow: new Float64Array(1),
				monthlyNominalIncomeFlow: new Float64Array(1),
				monthlyRealSpendingFlow: new Float64Array(1),
				monthlyNominalSpendingFlow: new Float64Array(1),
				lumpSumByMonth: new Float64Array(1)
			},
			1_000,
			1,
			{ kind: 'fixed' },
			0,
			0,
			0.15
		);

		expect(result.finalBalance).toBeCloseTo(1_000 - (1_000 * 0.1 * 0.15) / 1.1, 12);
	});
});

describe('regime bootstrap is mean-preserving', () => {
	// Regression guard for TODO 0.11. The sampler used to abort the current block whenever
	// the regime switched. Because a fresh block always *starts* on a month matching the new
	// regime, and crisis runs are shorter than growth runs, crisis months were over-drawn
	// ~1.06-1.09x — costing 0.64-1.29pp/yr of return on the shipped datasets. Blocks now run
	// to completion and the regime only chooses the pool for the next block.
	//
	// The property to hold onto: over a long horizon with no fees, tax or cash flows, the
	// engine's median real growth must track the geometric mean of the series it was handed.
	// A biased sampler shows up here immediately.
	it('reproduces the source series geometric return over a long horizon', () => {
		// Clustered drawdowns, so regime detection has real structure to find.
		const rng = createRandomSource(24680);
		const series: number[] = [];
		let stressed = false;
		for (let i = 0; i < 720; i++) {
			if (rng.random() < (stressed ? 0.15 : 0.04)) stressed = !stressed;
			series.push(stressed ? rng.normal(-0.012, 0.055) : rng.normal(0.011, 0.026));
		}
		const sourceGeoMonthly =
			Math.pow(
				series.reduce((p, v) => p * (1 + v), 1),
				1 / series.length
			) - 1;
		const sourceGeoAnnual = Math.pow(1 + sourceGeoMonthly, 12) - 1;

		const months = 600;
		const input: RetirementInput = {
			simulationMode: 'historical',
			currentAge: 30,
			retirementAge: 80,
			simulateUntilAge: 80,
			currentSavings: 100_000,
			meanReturn: 0.07,
			returnVariability: 0.14,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: 0,
			// Zero inflation so the deflator does not confound the comparison.
			inflationMean: 0,
			inflationVariability: 0,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			inflationCrisisSpread: 0,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			safeWithdrawalRate: 0.04,
			simulations: 4000,
			seed: 5150,
			blockLength: 6,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.09,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.24
			},
			historicalMonthlyReturns: series
		};

		const result = runMonteCarloSimulation(input, [], [], [], months, months - 1);
		const median = result.simulation.percentiles.p50[months - 1];
		const engineAnnual = Math.pow(median / 100_000, 12 / months) - 1;

		// The old sampler came in roughly a full percentage point light; 0.35pp leaves room for
		// Monte Carlo noise and the median-vs-geometric-mean gap without admitting that bias.
		expect(Math.abs(engineAnnual - sourceGeoAnnual)).toBeLessThan(0.0035);
		// 4000 paths x 600 months is the heaviest test in the suite and it sits close enough to
		// vitest's 5s default that it times out when the full suite runs its workers in parallel.
		// The generous budget is about scheduling contention, not about the assertion above.
	}, 30_000);
});

describe('degenerate block lengths are normalized', () => {
	// The UI's `min="1"` is not an invariant at the engine boundary: the field can be cleared
	// and a restored share link carries whatever number was in the URL. Zero used to panic the
	// Rust engine on a `usize` underflow while this engine quietly redrew a block every month,
	// so the same input produced two different simulations. Both engines now floor the block at
	// 1, which is what a zero-length block degenerates to anyway.
	const series = Array.from({ length: 600 }, (_, month) => 0.006 + 0.03 * Math.sin(month * 0.37));

	function blockInput(blockLength: number | undefined): RetirementInput {
		return {
			simulationMode: 'historical',
			currentAge: 40,
			retirementAge: 60,
			simulateUntilAge: 70,
			currentSavings: 250_000,
			meanReturn: 0.07,
			returnVariability: 0.14,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: 0,
			inflationMean: 0.02,
			inflationVariability: 0.01,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			inflationCrisisSpread: 0.015,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			// Small and short on purpose: every assertion here is an exact-equality comparison
			// between two runs, so extra paths buy nothing but suite time.
			safeWithdrawalRate: 0.04,
			simulations: 120,
			seed: 8675309,
			blockLength,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.09,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.24
			},
			historicalMonthlyReturns: series
		};
	}

	const MONTHS = (70 - 40) * 12;
	const RETIRE_MONTH = (60 - 40) * 12;
	const run = (blockLength: number | undefined) =>
		runMonteCarloSimulation(blockInput(blockLength), [], [], [], MONTHS, RETIRE_MONTH);

	it('treats a zero block length as a one-month block', () => {
		const zero = run(0);
		expect(zero.stats.finalMedian).toBeTypeOf('number');
		expect(Number.isFinite(zero.stats.finalMedian)).toBe(true);
		expect(zero.stats.finalMedian).toBe(run(1).stats.finalMedian);
	});

	it('floors a negative block length at one month', () => {
		expect(run(-6).stats.finalMedian).toBe(run(1).stats.finalMedian);
	});

	it('truncates a fractional block length toward the shorter block', () => {
		expect(run(6.7).stats.finalMedian).toBe(run(6).stats.finalMedian);
	});

	it('falls back to the default when the block length is not a number', () => {
		expect(run(Number.NaN).stats.finalMedian).toBe(run(undefined).stats.finalMedian);
	});
});

describe('nominal cashflows deflated by realized inflation', () => {
	// TODO 0.3. Nominal (non-inflation-adjusted) items used to be divided by a deterministic
	// (1+inflationMean)^years index computed once outside the simulation, while balances were
	// deflated by the per-path stochastic inflation. A fixed annuity therefore never lost
	// purchasing power faster on a high-inflation path — exactly the risk of holding one —
	// and the two sides of the ledger were using different price indices.
	//
	// With inflation volatility set to zero the whole thing is deterministic, so the engine's
	// answer can be checked against an exact hand computation.
	const flatReturns = new Array(240).fill(0); // 0% market return every month
	const ANNUAL_INFLATION = 0.12; // => exactly 1% per month, since monthlyMean = annual/12
	const MONTHLY_INFLATION = ANNUAL_INFLATION / 12;
	const MONTHS = 24;

	function nominalIncomeInput(): RetirementInput {
		return {
			simulationMode: 'historical',
			currentAge: 60,
			retirementAge: 60,
			simulateUntilAge: 62,
			currentSavings: 0,
			meanReturn: 0,
			returnVariability: 0,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: 0,
			inflationMean: ANNUAL_INFLATION,
			inflationVariability: 0,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			inflationCrisisSpread: 0,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			safeWithdrawalRate: 0.04,
			simulations: 400,
			seed: 777,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0,
				growthStd: 0,
				crisisMean: 0,
				crisisStd: 0
			},
			historicalMonthlyReturns: flatReturns
		};
	}

	const nominalIncome: IncomeSource[] = [
		{
			id: 'is-nominal',
			label: 'Fixed annuity',
			fromAge: 60,
			toAge: 62,
			yearlyAmount: 12000,
			inflationAdjusted: false
		}
	];

	it('deflates a fixed annuity by the same index the balance is deflated by', () => {
		const result = runMonteCarloSimulation(nominalIncomeInput(), [], nominalIncome, [], MONTHS, 0);

		// Reproduce the engine's accounting exactly: the flow enters in pre-month-m money, so
		// the nominal face value is divided by the index accumulated through month m-1, and
		// the balance is then deflated by month m's inflation.
		let expected = 0;
		let index = 1;
		for (let m = 0; m < MONTHS; m++) {
			expected += 1000 / index; // 12000/yr = 1000/month, face value
			expected /= 1 + MONTHLY_INFLATION;
			index *= 1 + MONTHLY_INFLATION;
		}

		expect(result.stats.finalMedian).toBeCloseTo(expected, 6);
	});

	it('erodes a nominal annuity more than an inflation-adjusted one of the same size', () => {
		const nominal = runMonteCarloSimulation(nominalIncomeInput(), [], nominalIncome, [], MONTHS, 0);
		const realTerms = runMonteCarloSimulation(
			nominalIncomeInput(),
			[],
			[{ ...nominalIncome[0], inflationAdjusted: true }],
			[],
			MONTHS,
			0
		);
		expect(nominal.stats.finalMedian).toBeLessThan(realTerms.stats.finalMedian);
	});

	it('uses the calibrated monthly regime weights for modeled inflation', () => {
		const input: RetirementInput = {
			...nominalIncomeInput(),
			historicalMomentTargeting: true,
			historicalAnnualReturns: Array<number>(25).fill(0),
			historicalMonthlyReturns: flatReturns.map((_, month) => (month % 6 === 0 ? -0.03 : 0.01)),
			returnVariability: 0.1,
			currentSavings: 100_000,
			inflationMean: 0.025,
			inflationVariability: 0.02,
			inflationCrisisSpread: 0.03
		};
		const differentTemplate = {
			...input,
			regimeModel: { ...input.regimeModel, stayGrowth: 0.6, stayCrisis: 0.9 }
		};
		const run = (scenario: RetirementInput) =>
			runMonteCarloSimulation(scenario, [], nominalIncome, [], MONTHS, 0).simulation
				.finalPercentiles;

		// Both forecasts sample the same calibrated chain. Changing a fallback template
		// cannot change the real value of the nominal income or the terminal portfolio.
		expect(run(differentTemplate)).toEqual(run(input));
	});

	it('makes outcomes path-dependent once inflation is volatile', () => {
		// With the old deterministic index the annuity's real value was identical on every
		// path; now it tracks each path's own realized inflation, so outcomes disperse.
		const volatile = runMonteCarloSimulation(
			{ ...nominalIncomeInput(), inflationVariability: 0.05, simulations: 2000 },
			[],
			nominalIncome,
			[],
			MONTHS,
			0
		);
		expect(volatile.stats.finalHigh).toBeGreaterThan(volatile.stats.finalLow);
	});
});

describe('coast FIRE age', () => {
	// Coast removes only positive contributions; deficits and lump sums remain scheduled.
	const monthly: number[] = [];
	for (let i = 0; i < 300; i++) monthly.push(i % 7 === 0 ? -0.03 : 0.014);

	function saver(overrides: Partial<RetirementInput> = {}): RetirementInput {
		return {
			simulationMode: 'historical',
			currentAge: 35,
			retirementAge: 62,
			simulateUntilAge: 88,
			currentSavings: 100_000,
			meanReturn: 0.075,
			returnVariability: 0.15,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: -0.1,
			inflationMean: 0.02,
			inflationVariability: 0.01,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			inflationCrisisSpread: 0.015,
			blockLength: 6,
			annualFeePercent: 0.004,
			taxOnGainsPercent: 0.1,
			safeWithdrawalRate: 0.04,
			simulations: 400,
			seed: 9090,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.09,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.24
			},
			historicalMonthlyReturns: monthly,
			...overrides
		};
	}

	const spending: SpendingPeriod[] = [
		{
			id: 'sp-default',
			label: 'Living',
			fromAge: 35,
			toAge: 88,
			yearlyAmount: 48000,
			inflationAdjusted: true
		}
	];
	const bigSaver: IncomeSource[] = [
		{
			id: 'is-default',
			label: 'Salary',
			fromAge: 35,
			toAge: 62,
			yearlyAmount: 58000,
			inflationAdjusted: true
		}
	];
	const months = (88 - 35) * 12;
	const retireMonth = (62 - 35) * 12;

	it('reports an age between today and retirement for a net saver', () => {
		const result = runMonteCarloSimulation(saver(), spending, bigSaver, [], months, retireMonth);
		expect(result.stats.coastAge).not.toBeNull();
		expect(result.stats.coastAge!).toBeGreaterThanOrEqual(35);
		expect(result.stats.coastAge!).toBeLessThanOrEqual(62);
	});

	it('lands strictly inside the accumulation window rather than at an endpoint', () => {
		// Calibrated so the answer is genuinely interior: the saver can neither stop today nor
		// needs to contribute right up to retirement. A degenerate endpoint would pass the
		// bounds check above while telling us nothing.
		const coastAge = runMonteCarloSimulation(saver(), spending, bigSaver, [], months, retireMonth)
			.stats.coastAge;
		expect(coastAge).not.toBeNull();
		expect(coastAge!).toBeGreaterThan(35);
		expect(coastAge!).toBeLessThan(62);
	});

	it('is no later when the saver starts with more money', () => {
		// Monotone in starting wealth: more capital can only bring the coast age forward.
		const poorer = runMonteCarloSimulation(
			saver({ currentSavings: 100_000 }),
			spending,
			bigSaver,
			[],
			months,
			retireMonth
		);
		const richer = runMonteCarloSimulation(
			saver({ currentSavings: 300_000 }),
			spending,
			bigSaver,
			[],
			months,
			retireMonth
		);
		expect(poorer.stats.coastAge).not.toBeNull();
		expect(richer.stats.coastAge).not.toBeNull();
		expect(richer.stats.coastAge!).toBeLessThanOrEqual(poorer.stats.coastAge!);
	});

	it('returns null when the target is unreachable even by contributing to retirement', () => {
		const brokeInput = saver({ currentSavings: 5_000 });
		const tinyIncome: IncomeSource[] = [
			{
				id: 'is-default',
				label: 'Salary',
				fromAge: 35,
				toAge: 62,
				yearlyAmount: 31000,
				inflationAdjusted: true
			}
		];
		const result = runMonteCarloSimulation(
			brokeInput,
			spending,
			tinyIncome,
			[],
			months,
			retireMonth
		);
		expect(result.stats.successProbability).toBeLessThan(0.95);
		expect(result.stats.coastAge).toBeNull();
	});

	it('returns null for a net drawer, who has no contributions to stop', () => {
		const noIncome: IncomeSource[] = [];
		const result = runMonteCarloSimulation(saver(), spending, noIncome, [], months, retireMonth);
		expect(result.stats.coastAge).toBeNull();
	});

	it('remains valid when positive-contribution and deficit months coexist', () => {
		const mixedSpending: SpendingPeriod[] = [
			{
				id: 'early',
				label: 'Early living',
				fromAge: 35,
				toAge: 40,
				yearlyAmount: 48000,
				inflationAdjusted: true
			},
			{
				id: 'later',
				label: 'Later living',
				fromAge: 40,
				toAge: 88,
				yearlyAmount: 76000,
				inflationAdjusted: true
			}
		];
		const result = runMonteCarloSimulation(
			saver({ currentSavings: 2_000_000 }),
			mixedSpending,
			bigSaver,
			[],
			months,
			retireMonth
		);

		// The overall pre-retirement net flow is negative, but early positive contributions
		// still exist and can be stopped without erasing the later deficits.
		expect(result.stats.coastAge).not.toBeNull();
		expect(result.stats.coastAge!).toBeGreaterThanOrEqual(35);
		expect(result.stats.coastAge!).toBeLessThanOrEqual(62);
	});
});

describe('exact path evaluator', () => {
	const fixed = { kind: 'fixed' as const };
	const emptyCashflows = (
		months: number,
		spending: Float64Array,
		income = new Float64Array(months)
	) => ({
		monthlyRealIncomeFlow: income,
		monthlyNominalIncomeFlow: new Float64Array(months),
		monthlyRealSpendingFlow: spending,
		monthlyNominalSpendingFlow: new Float64Array(months),
		lumpSumByMonth: new Float64Array(months)
	});

	it.each(['guardrails', 'percentOfPortfolio'] as const)(
		'%s waits for a delayed spending phase instead of anchoring to zero',
		(kind) => {
			const result = evaluatePath(
				{ assetReturns: new Float64Array(2), inflationRates: new Float64Array(2) },
				emptyCashflows(2, new Float64Array([0, 100])),
				1_000,
				2,
				{ kind },
				0,
				0,
				0
			);
			expect(result.finalBalance).toBeCloseTo(900, 12);
		}
	);

	it('percent-of-portfolio offsets a pension that starts between annual reviews', () => {
		const result = evaluatePath(
			{ assetReturns: new Float64Array(2), inflationRates: new Float64Array(2) },
			emptyCashflows(2, new Float64Array([100, 100]), new Float64Array([0, 80])),
			1_000,
			2,
			{ kind: 'percentOfPortfolio' },
			0,
			0,
			0
		);
		expect(result.finalBalance).toBeCloseTo(940, 12);
	});

	it('does not call an exactly balanced zero-savings path depleted', () => {
		const months = 12;
		const zeroes = new Float64Array(months);
		const result = evaluatePath(
			{ assetReturns: zeroes, inflationRates: zeroes },
			{
				monthlyRealIncomeFlow: new Float64Array(months).fill(100),
				monthlyNominalIncomeFlow: zeroes,
				monthlyRealSpendingFlow: new Float64Array(months).fill(100),
				monthlyNominalSpendingFlow: zeroes,
				lumpSumByMonth: zeroes
			},
			0,
			months,
			fixed,
			0,
			0,
			0
		);

		expect(result.finalBalance).toBe(0);
		expect(result.cumulativeShortfall).toBe(0);
		expect(result.depleted).toBe(false);
		expect(result.depletedMonths).toBe(0);
		expect(result.firstDepletionMonth).toBeNull();
	});

	/**
	 * The reason `firstDepletionMonth` has to be recorded rather than inferred: a balance
	 * can come back above zero when later income or a lump sum arrives, so the zero months
	 * are neither contiguous nor at the tail, and `months - depletedMonths` is not the
	 * month the money first ran out. Here the run is short in months 1-2 and solvent again
	 * from month 3 — onset is month 1, but only two months were ever spent at zero.
	 */
	it('records the first shortfall month, not one inferred from the zero-month count', () => {
		const months = 6;
		const zeroes = new Float64Array(months);
		const income = new Float64Array(months);
		income[3] = 500; // a pension or lump sum landing after the shortfall
		const result = evaluatePath(
			{ assetReturns: zeroes, inflationRates: zeroes },
			{
				monthlyRealIncomeFlow: income,
				monthlyNominalIncomeFlow: zeroes,
				monthlyRealSpendingFlow: new Float64Array(months).fill(100),
				monthlyNominalSpendingFlow: zeroes,
				lumpSumByMonth: zeroes
			},
			100,
			months,
			fixed,
			0,
			0,
			0
		);

		expect(result.firstDepletionMonth).toBe(1);
		expect(result.depletedMonths).toBe(2);
		// The naive inference would put onset at month 4, two months too late.
		expect(months - result.depletedMonths).not.toBe(result.firstDepletionMonth);
		expect(result.finalBalance).toBeGreaterThan(0);
	});

	it("deflates nominal cash flows by the tape's realized inflation", () => {
		const result = evaluatePath(
			{
				assetReturns: new Float64Array([0, 0]),
				inflationRates: new Float64Array([0.1, 0])
			},
			{
				monthlyRealIncomeFlow: new Float64Array(2),
				monthlyNominalIncomeFlow: new Float64Array([0, 110]),
				monthlyRealSpendingFlow: new Float64Array(2),
				monthlyNominalSpendingFlow: new Float64Array(2),
				lumpSumByMonth: new Float64Array(2)
			},
			1,
			2,
			fixed,
			0,
			0,
			0
		);

		expect(result.finalBalance).toBeCloseTo(1 / 1.1 + 100, 12);
	});

	it('recomputes balance-dependent annual tax on the replayed capital', () => {
		const assetReturns = new Float64Array(12);
		assetReturns[0] = 0.1;
		const empty = new Float64Array(12);
		const result = evaluatePath(
			{ assetReturns, inflationRates: empty },
			{
				monthlyRealIncomeFlow: empty,
				monthlyNominalIncomeFlow: empty,
				monthlyRealSpendingFlow: empty,
				monthlyNominalSpendingFlow: empty,
				lumpSumByMonth: empty
			},
			100,
			12,
			fixed,
			0,
			0,
			0.5
		);

		expect(result.finalBalance).toBeCloseTo(105, 12);
	});

	it('stops only positive contributions while preserving deficits and lump sums', () => {
		const result = evaluatePath(
			{
				assetReturns: new Float64Array(2),
				inflationRates: new Float64Array(2)
			},
			{
				monthlyRealIncomeFlow: new Float64Array([100, 0]),
				monthlyNominalIncomeFlow: new Float64Array(2),
				monthlyRealSpendingFlow: new Float64Array([50, 50]),
				monthlyNominalSpendingFlow: new Float64Array(2),
				lumpSumByMonth: new Float64Array([0, -25])
			},
			100,
			2,
			fixed,
			2,
			0,
			0,
			0
		);

		expect(Array.from(result.balances)).toEqual([100, 25]);
	});
});

describe('annual-mode intra-year variation', () => {
	// TODO 0.7: annual-mode bootstrapping used to hold one constant monthly rate for the
	// whole year, so a path that dipped below zero mid-year and recovered by December was
	// invisible to monthly-granularity ruin. Spreading the year adds that variation while
	// preserving the drawn annual return exactly.
	function annualOnlyInput(overrides: Partial<RetirementInput> = {}): RetirementInput {
		return {
			simulationMode: 'historical',
			currentAge: 60,
			retirementAge: 60,
			simulateUntilAge: 85,
			currentSavings: 700_000,
			meanReturn: 0.07,
			returnVariability: 0.18,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: 0,
			inflationMean: 0.02,
			inflationVariability: 0.005,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			inflationCrisisSpread: 0,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			safeWithdrawalRate: 0.04,
			simulations: 1500,
			seed: 5150,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.09,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.24
			},
			// 30 annual observations, no monthly history => Mode B.
			historicalAnnualReturns: [
				0.14, 0.1, 0.08, 0.18, -0.22, 0.07, 0.03, -0.15, 0.12, 0.11, 0.06, 0.09, -0.2, 0.16, 0.05,
				0.04, 0.13, -0.12, 0.1, 0.08, 0.09, 0.07, -0.18, 0.15, 0.1, 0.02, -0.05, 0.19, 0.11, -0.09
			],
			historicalMonthlyReturns: undefined,
			...overrides
		};
	}

	const spending: SpendingPeriod[] = [
		{
			id: 'sp',
			label: 'Living',
			fromAge: 60,
			toAge: 85,
			yearlyAmount: 42000,
			inflationAdjusted: true
		}
	];
	const months = 300;

	it('leaves annual return distribution intact (returnVariability drives only intra-year spread)', () => {
		// The annual series is bootstrapped identically either way, so the summary annual
		// return moments must not shift when intra-year variation is switched on.
		const flat = runMonteCarloSimulation(
			annualOnlyInput({ returnVariability: 0 }),
			spending,
			[],
			[],
			months,
			0
		);
		const spread = runMonteCarloSimulation(annualOnlyInput(), spending, [], [], months, 0);
		expect(spread.stats.returnMoments.arithmeticMean).toBeCloseTo(
			flat.stats.returnMoments.arithmeticMean,
			10
		);
		expect(spread.stats.returnMoments.stdDev).toBeCloseTo(flat.stats.returnMoments.stdDev, 10);
	});

	it('exposes within-year ruin that a constant monthly rate would hide', () => {
		// Deterministic and fully controlled: two tapes that compound to the *same* annual
		// return (0%), one flat and one with the year's loss front-loaded. Only the intra-year
		// path differs, so the outcome difference can only come from within-year sequencing.
		//
		// This deliberately does not compare two `runMonteCarloSimulation` calls with
		// `returnVariability` 0 vs 0.18. Those consume different RNG streams —
		// `spreadAnnualReturnAcrossMonths` returns early without drawing when the monthly std
		// is zero — so they sample different annual returns entirely. Across eight seeds that
		// comparison flips sign four times, with a spread of ±3pp against a Monte Carlo
		// standard error of ~1.05pp at 1500 paths: it measured noise, not sequencing.
		const monthCount = 12;
		const crashFactor = 0.15;
		// Eleven recovery months that exactly undo the crash: 0.15 * f^11 = 1.
		const recoveryFactor = (1 / crashFactor) ** (1 / 11);

		const flatTape = {
			assetReturns: new Float64Array(monthCount).fill(0),
			inflationRates: new Float64Array(monthCount).fill(0)
		};
		const frontLoadedLoss = new Float64Array(monthCount).fill(recoveryFactor - 1);
		frontLoadedLoss[0] = crashFactor - 1;
		const spreadTape = {
			assetReturns: frontLoadedLoss,
			inflationRates: new Float64Array(monthCount).fill(0)
		};

		// Both years compound to the same total return.
		const compound = (returns: Float64Array) =>
			Array.from(returns).reduce((product, r) => product * (1 + r), 1);
		expect(compound(flatTape.assetReturns)).toBeCloseTo(compound(spreadTape.assetReturns), 10);

		const drawdownInput = annualOnlyInput({
			currentAge: 60,
			retirementAge: 60,
			simulateUntilAge: 61
		});
		const drawdownSpending: SpendingPeriod[] = [
			{
				id: 'sp',
				label: 'Living',
				fromAge: 60,
				toAge: 61,
				yearlyAmount: 60000,
				inflationAdjusted: true
			}
		];
		const cashflows = buildCashflowArrays(drawdownInput, drawdownSpending, [], [], monthCount);
		const evaluate = (tape: typeof flatTape) =>
			evaluatePath(tape, cashflows, 66000, monthCount, { kind: 'fixed' }, 0, 0, 0);

		const flat = evaluate(flatTape);
		const spread = evaluate(spreadTape);

		// The flat year never dips: the same annual return leaves the plan solvent throughout.
		expect(flat.depleted).toBe(false);
		expect(flat.finalBalance).toBeGreaterThan(0);
		// The front-loaded year sells into the trough and cannot be rescued by the recovery.
		expect(spread.depleted).toBe(true);
		expect(spread.cumulativeShortfall).toBeGreaterThan(0);
	});
});

describe('portfolio kurtosis blending', () => {
	// The fourth moment of a sum is dominated by its cross terms. Omitting them made a
	// blend of normals report kurtosis 1.5 — thinner than normal — which told the
	// Student-t mapping there was no excess kurtosis to reproduce (TODO 0.5).
	const normal = (std: number) => ({ std, skew: 0, kurt: 3 });

	function blendOf(stocks: number, bonds: number, bank: number, rho: number, stockKurt = 3) {
		return blendPortfolioMetrics(
			{
				stockMean: 0.08,
				stockStd: 0.16,
				stockSkew: 0,
				stockKurt,
				bondMean: 0.04,
				bondStd: 0.09,
				bondSkew: 0,
				bondKurt: normal(0.09).kurt,
				bankMean: 0.03,
				bankStd: 0.03,
				bankSkew: 0,
				bankKurt: normal(0.03).kurt
			},
			{ stocks, bonds, bank },
			rho
		);
	}

	it('gives exactly 3 for any blend of uncorrelated normals', () => {
		for (const [s, b, c] of [
			[0.5, 0.5, 0],
			[0.6, 0.3, 0.1],
			[0.34, 0.33, 0.33],
			[0.9, 0.05, 0.05]
		]) {
			expect(blendOf(s, b, c, 0).kurtosis).toBeCloseTo(3, 9);
		}
	});

	it('gives exactly 3 for correlated normals too', () => {
		for (const rho of [-0.5, -0.1, 0, 0.3, 0.9]) {
			expect(blendOf(0.6, 0.3, 0.1, rho).kurtosis).toBeCloseTo(3, 9);
		}
	});

	it('preserves a single asset kurtosis when the portfolio is 100% that asset', () => {
		expect(blendOf(1, 0, 0, 0, 7).kurtosis).toBeCloseTo(7, 9);
	});

	it('reports excess kurtosis when a component is fat-tailed', () => {
		const fat = blendOf(0.6, 0.3, 0.1, -0.1, 9);
		const thin = blendOf(0.6, 0.3, 0.1, -0.1, 3);
		expect(fat.kurtosis).toBeGreaterThan(thin.kurtosis);
		expect(fat.kurtosis).toBeGreaterThan(3);
	});
});

describe('current-conditions expected returns', () => {
	const dataset = {
		generatedAt: '2026-07-21T00:00:00.000Z',
		methodology: { frequency: '', annualization: '', cash: '' },
		regions: {
			USD: {
				code: 'USD' as const,
				label: 'United States',
				years: [2024],
				sampleSize: 1,
				coverage: '1961-2025',
				assetMoments: {
					equity: {
						arithmeticMean: 0.12,
						geometricMean: 0.106,
						stdDev: 0.165,
						skewness: -0.3,
						kurtosis: 3.4
					},
					bond: {
						arithmeticMean: 0.063,
						geometricMean: 0.058,
						stdDev: 0.092,
						skewness: 0.2,
						kurtosis: 3.9
					},
					cash: {
						arithmeticMean: 0.045,
						geometricMean: 0.045,
						stdDev: 0.033,
						skewness: 0.5,
						kurtosis: 2.8
					}
				},
				annualSeries: [],
				currentConditions: { asOf: '2026-01', bondYield: 0.0421, cashRate: 0.0357 }
			}
		}
	} as unknown as HistoricalMarketDataset;

	it('anchors means to current yields while keeping historical shape', () => {
		const result = buildCurrentConditionsMetrics(dataset, 'USD');
		expect(result).not.toBeNull();

		// ERP = historical equity mean − historical bond mean = 12% − 6.3% = 5.7%
		expect(result!.equityRiskPremium).toBeCloseTo(0.057, 6);
		// Bonds and cash take the configured dated yields directly; equity is yield + ERP.
		expect(result!.metrics.bondMean).toBeCloseTo(0.0421, 6);
		expect(result!.metrics.bankMean).toBeCloseTo(0.0357, 6);
		expect(result!.metrics.stockMean).toBeCloseTo(0.0421 + 0.057, 6);
		// Only means move — the distribution's shape stays historical.
		expect(result!.metrics.stockStd).toBeCloseTo(0.165, 6);
		expect(result!.metrics.bondStd).toBeCloseTo(0.092, 6);
		expect(result!.metrics.stockSkew).toBeCloseTo(-0.3, 6);
		expect(result!.metrics.bondKurt).toBeCloseTo(3.9, 6);
		expect(result!.asOf).toBe('2026-01');
	});

	it('returns null when the dataset has no current-conditions block', () => {
		const withoutConditions = {
			...dataset,
			regions: { USD: { ...dataset.regions.USD, currentConditions: null } }
		} as unknown as HistoricalMarketDataset;
		expect(buildCurrentConditionsMetrics(withoutConditions, 'USD')).toBeNull();
	});
});

describe('joint return/inflation bootstrap', () => {
	// A history with PERSISTENT stagflation: alternating 12-month runs of
	// (bad returns + high inflation) and (good returns + zero inflation) — the 1970s
	// pattern. Persistence is what makes the pairing bite: with block bootstrapping a
	// path can land in a sustained stagflation run, which independent i.i.d. inflation
	// at the same mean can never produce.
	//
	// Mechanism note: with no cash flows, terminal real wealth is Π(1+r)/Π(1+π), so the
	// *pairing* cancels and only the inflation multiset matters. What the joint bootstrap
	// changes is the shape of the real-return path — sustained real drawdowns — which
	// shows up as a materially fatter left tail, exactly the risk TODO 0.4 says
	// independence understates.
	const MONTHLY_INFLATION_MEAN = 0.005;
	const returns: number[] = [];
	const inflation: number[] = [];
	for (let cycle = 0; cycle < 20; cycle++) {
		for (let i = 0; i < 12; i++) {
			returns.push(-0.01);
			inflation.push(0.01);
		}
		for (let i = 0; i < 12; i++) {
			returns.push(0.035);
			inflation.push(0.0);
		}
	}

	function input(withJoint: boolean): RetirementInput {
		return {
			currentAge: 60,
			retirementAge: 60,
			simulateUntilAge: 90,
			currentSavings: 1_000_000,
			meanReturn: 0.15,
			returnVariability: 0.15,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: 0,
			// The engine converts with monthlyMean = annualMean / 12, so this makes the
			// independent draw's mean exactly equal the historical series' mean.
			inflationMean: MONTHLY_INFLATION_MEAN * 12,
			inflationVariability: 0.0001, // near-deterministic: isolate pairing from noise
			inflationSkewness: 0,
			inflationKurtosis: 3,
			inflationCrisisSpread: 0,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			safeWithdrawalRate: 0.04,
			simulations: 2000,
			seed: 31337,
			blockLength: 6,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.15,
				growthStd: 0.12,
				crisisMean: -0.08,
				crisisStd: 0.2
			},
			historicalMonthlyReturns: returns,
			historicalMonthlyInflation: withJoint ? inflation : undefined
		};
	}

	const spending: SpendingPeriod[] = [
		{
			id: 'sp-default',
			label: 'Living',
			fromAge: 60,
			toAge: 90,
			yearlyAmount: 50000,
			inflationAdjusted: true
		}
	];
	const months = 360;

	it('produces a fatter left tail than independent inflation at the same mean', () => {
		const independent = runMonteCarloSimulation(input(false), spending, [], [], months, 0);
		const joint = runMonteCarloSimulation(input(true), spending, [], [], months, 0);

		// Identical nominal returns and identical average inflation — the only difference is
		// that inflation is drawn from the same historical month as the return.
		//
		// Success probability is the tail statistic here rather than P10: in a scenario built
		// around sustained stagflation the bottom decile depletes entirely under both
		// settings, so P10 is pinned at zero and cannot discriminate.
		expect(joint.stats.successProbability).toBeLessThan(independent.stats.successProbability);
	});

	it('ignores a misaligned inflation series rather than mispairing it', () => {
		const misaligned = { ...input(true), historicalMonthlyInflation: inflation.slice(0, 100) };
		const withoutSeries = runMonteCarloSimulation(input(false), spending, [], [], months, 0);
		const result = runMonteCarloSimulation(misaligned, spending, [], [], months, 0);
		expect(result.stats.finalMedian).toBeCloseTo(withoutSeries.stats.finalMedian, 6);
	});
});

describe('historical inflation shown matches the inflation simulated', () => {
	const dataset = JSON.parse(
		readFileSync(join(process.cwd(), 'static', 'assets', 'historical-market-data.json'), 'utf8')
	) as HistoricalMarketDataset;
	const years = 30;

	it.each(['WORLD', 'USD', 'GBP', 'EUR'] as const)('%s', (region) => {
		const shown = summarizeSeriesDistribution(buildHistoricalAnnualInflation(dataset, region));
		const { inflation } = buildPortfolioHistoricalMonthlySeries(dataset, region, {
			stocks: 1,
			bonds: 0,
			bank: 0
		});
		expect(inflation.length).toBeGreaterThan(120);

		// With zero returns and no cash flows, real wealth is exactly 1 / price index.
		const result = runMonteCarloSimulation(
			{
				currentAge: 60,
				retirementAge: 60,
				simulateUntilAge: 60 + years,
				currentSavings: 1_000_000,
				meanReturn: 0,
				returnVariability: 0,
				returnSkewness: 0,
				returnKurtosis: 3,
				equityBondCorrelation: 0,
				inflationMean: shown.mean,
				inflationVariability: shown.std,
				inflationSkewness: shown.skewness,
				inflationKurtosis: shown.kurtosis,
				annualFeePercent: 0,
				taxOnGainsPercent: 0,
				safeWithdrawalRate: 0.04,
				simulations: 2000,
				seed: 30,
				blockLength: 6,
				regimeModel: {
					stayGrowth: 0.92,
					stayCrisis: 0.68,
					growthMean: 0,
					growthStd: 0,
					crisisMean: 0,
					crisisStd: 0
				},
				historicalMonthlyReturns: inflation.map(() => 0),
				historicalMonthlyInflation: inflation
			},
			[],
			[],
			[],
			years * 12,
			0
		);
		const simulatedRate = (1_000_000 / result.stats.finalMedian) ** (1 / years) - 1;
		const shownGeometricRate = shown.mean - shown.std ** 2 / 2;
		expect(Math.abs(simulatedRate - shownGeometricRate)).toBeLessThan(0.002);
	});

	it('compounds full calendar years and ignores partial ones', () => {
		const row = (month: string, inflation?: number) => ({
			month,
			equity: 0,
			bond: 0,
			cash: 0,
			inflation
		});
		const fullYear = Array.from({ length: 12 }, (_, i) =>
			row(`2001-${String(i + 1).padStart(2, '0')}`, 0.01)
		);
		const withRows = (monthlySeries: unknown[]) =>
			({ regions: { USD: { monthlySeries } } }) as unknown as HistoricalMarketDataset;

		const annual = buildHistoricalAnnualInflation(
			withRows([row('2000-12', 0.5), ...fullYear, row('2002-01', 0.5)]),
			'USD'
		);
		expect(annual).toHaveLength(1);
		expect(annual[0]).toBeCloseTo(1.01 ** 12 - 1, 12);
		expect(buildHistoricalAnnualInflation(withRows([...fullYear, row('2002-01')]), 'USD')).toEqual(
			[]
		);
		expect(buildHistoricalAnnualInflation(null, 'USD')).toEqual([]);
	});
});

describe('real return shape', () => {
	const normal = { skewness: 0, kurtosis: 3 };

	it('weights each series by its volatility', () => {
		const inflation = { std: 0.05, skewness: 2, kurtosis: 7 };
		const calm = estimateRealReturnShape({ std: 0.15, ...normal }, inflation);
		// -2 * 0.05^3 / 0.025^1.5 and 3 + 4 * 0.05^4 / 0.025^2
		expect(calm.skewness).toBeCloseTo(-0.0632, 4);
		expect(calm.kurtosis).toBeCloseTo(3.04, 6);

		const onlyInflation = estimateRealReturnShape({ std: 0, ...normal }, inflation);
		expect(onlyInflation.skewness).toBeCloseTo(-2, 9);
		expect(onlyInflation.kurtosis).toBeCloseTo(7, 9);
	});

	it('leaves the nominal shape alone when inflation is constant', () => {
		const shape = estimateRealReturnShape(
			{ std: 0.15, skewness: -0.4, kurtosis: 4 },
			{ std: 0, ...normal }
		);
		expect(shape.skewness).toBeCloseTo(-0.4, 9);
		expect(shape.kurtosis).toBeCloseTo(4, 9);
	});
});

describe('withdrawal strategies', () => {
	// Guardrails and percent-of-portfolio adapt spending downward in bad markets, so both
	// should yield a higher success probability than fixed real spending on an otherwise
	// identical, stressed scenario (same seed ⇒ identical return paths).
	function stressedInput(strategy?: RetirementInput['withdrawalStrategy']): RetirementInput {
		// ~5.4%/yr nominal with a periodic -9% crash month for volatility; at 900k savings
		// and 40k spend the fixed strategy succeeds ~50% of the time, leaving headroom for
		// the adaptive strategies to demonstrably improve on it.
		const monthlyPattern: number[] = [];
		for (let i = 0; i < 240; i++) monthlyPattern.push(i % 12 === 0 ? -0.09 : 0.013);
		return {
			currentAge: 60,
			retirementAge: 60,
			simulateUntilAge: 90,
			currentSavings: 900_000,
			meanReturn: 0.054,
			returnVariability: 0.14,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: 0,
			inflationMean: 0.02,
			inflationVariability: 0.01,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			annualFeePercent: 0,
			taxOnGainsPercent: 0,
			safeWithdrawalRate: 0.04,
			simulations: 2000,
			seed: 777,
			withdrawalStrategy: strategy,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.054,
				growthStd: 0.12,
				crisisMean: -0.1,
				crisisStd: 0.22
			},
			historicalMonthlyReturns: monthlyPattern
		};
	}

	const spending: SpendingPeriod[] = [
		{
			id: 'sp-default',
			label: 'Living',
			fromAge: 60,
			toAge: 90,
			yearlyAmount: 40000,
			inflationAdjusted: true
		}
	];
	const months = 360;
	const retireMonth = 0;

	it('guardrails and percent-of-portfolio reduce ruin vs fixed spending', () => {
		const fixed = runMonteCarloSimulation(
			stressedInput({ kind: 'fixed' }),
			spending,
			[],
			[],
			months,
			retireMonth
		);
		const guardrails = runMonteCarloSimulation(
			stressedInput({
				kind: 'guardrails',
				guardrailBand: 0.2,
				adjustment: 0.1,
				spendingFloor: 0.6,
				spendingCeiling: 1.4
			}),
			spending,
			[],
			[],
			months,
			retireMonth
		);
		const percent = runMonteCarloSimulation(
			stressedInput({
				kind: 'percentOfPortfolio',
				withdrawalPercent: 0.045,
				spendingFloor: 0.5,
				spendingCeiling: 1.5
			}),
			spending,
			[],
			[],
			months,
			retireMonth
		);

		expect(guardrails.stats.successProbability).toBeGreaterThan(fixed.stats.successProbability);
		expect(percent.stats.successProbability).toBeGreaterThanOrEqual(fixed.stats.successProbability);
		// Three full runs, so this sits close enough to vitest's 5s default that it times out
		// when the browser project runs alongside this one. Same scheduling contention as the
		// long-horizon sampler test above, same remedy.
	}, 30_000);

	it('omitting the strategy behaves like fixed spending', () => {
		const noStrategy = runMonteCarloSimulation(
			stressedInput(undefined),
			spending,
			[],
			[],
			months,
			retireMonth
		);
		const fixed = runMonteCarloSimulation(
			stressedInput({ kind: 'fixed' }),
			spending,
			[],
			[],
			months,
			retireMonth
		);
		expect(noStrategy.stats.finalMedian).toBeCloseTo(fixed.stats.finalMedian, 6);
	});

	it('subtracts scheduled retirement income and bounds total percent-strategy spending', () => {
		const input = stressedInput({
			kind: 'percentOfPortfolio',
			withdrawalPercent: 0.04,
			spendingFloor: 0.6,
			spendingCeiling: 1.4
		});
		input.currentSavings = 1_000_000;
		const pension: IncomeSource[] = [
			{
				id: 'pension',
				label: 'State pension',
				fromAge: 60,
				toAge: 90,
				yearlyAmount: 30_000,
				inflationAdjusted: true
			}
		];

		const result = runMonteCarloSimulation(input, spending, pension, [], months, retireMonth);
		expect(result.stats.fiTargetSWR).toBeCloseTo(250_000, 6);

		const oneYearCashflows = buildCashflowArrays(input, spending, pension, [], 12);
		const evaluation = evaluatePath(
			{ assetReturns: new Float64Array(12), inflationRates: new Float64Array(12) },
			oneYearCashflows,
			1_000_000,
			12,
			input.withdrawalStrategy!,
			0,
			0,
			0
		);
		// Pension plus the 4% portfolio target would be 70k, so the 56k total-spending ceiling
		// limits the portfolio withdrawal to 26k rather than adding income after the clamp.
		expect(evaluation.finalBalance).toBeCloseTo(974_000, 6);
	});

	it('invests income above planned spending under guardrails', () => {
		const input = stressedInput({
			kind: 'guardrails',
			guardrailBand: 0.2,
			adjustment: 0.1,
			spendingFloor: 0.6,
			spendingCeiling: 1.4
		});
		input.currentSavings = 100_000;
		const lowerSpending: SpendingPeriod[] = [
			{
				id: 'sp-living',
				label: 'Living',
				fromAge: 60,
				toAge: 61,
				yearlyAmount: 30_000,
				inflationAdjusted: true
			}
		];
		const surplusPension: IncomeSource[] = [
			{
				id: 'is-pension',
				label: 'Pension',
				fromAge: 60,
				toAge: 61,
				yearlyAmount: 40_000,
				inflationAdjusted: true
			}
		];
		const cashflows = buildCashflowArrays(input, lowerSpending, surplusPension, [], 12);
		const evaluation = evaluatePath(
			{ assetReturns: new Float64Array(12), inflationRates: new Float64Array(12) },
			cashflows,
			100_000,
			12,
			input.withdrawalStrategy!,
			0,
			0,
			0
		);

		expect(evaluation.finalBalance).toBeCloseTo(110_000, 6);
	});

	type YearlyIncome = {
		fromAge: number;
		toAge: number;
		yearlyAmount: number;
		inflationAdjusted?: boolean;
	};

	/** Constant-return guardrails run: 40k planned spending from age 60. */
	function guardrailsYearEndBalances(
		income: YearlyIncome | YearlyIncome[],
		startBalance: number,
		years: number,
		{
			lumpSum,
			annualReturn = 0,
			annualInflation = 0
		}: {
			lumpSum?: { age: number; amount: number };
			annualReturn?: number;
			annualInflation?: number;
		} = {}
	): number[] {
		const input = stressedInput({ kind: 'guardrails' });
		input.currentAge = 60;
		const cashflows = buildCashflowArrays(
			input,
			[{ id: 'sp', label: 'Living', fromAge: 60, toAge: 60 + years, yearlyAmount: 40_000 }],
			[income].flat().map((row, index) => ({ id: `is-${index}`, label: 'Income', ...row })),
			lumpSum ? [{ id: 'ls', label: 'Lump sum', ...lumpSum }] : [],
			years * 12
		);
		const { balances } = evaluatePath(
			{
				assetReturns: new Float64Array(years * 12).fill((1 + annualReturn) ** (1 / 12) - 1),
				inflationRates: new Float64Array(years * 12).fill((1 + annualInflation) ** (1 / 12) - 1)
			},
			cashflows,
			startBalance,
			years * 12,
			input.withdrawalStrategy!,
			0,
			0,
			0
		);
		return Array.from({ length: years }, (_, year) => balances[year * 12 + 11]);
	}

	it('activates guardrails when bridge income stops covering the plan', () => {
		// 45k income funds the 40k plan for five years, growing 200k to 225k, which becomes the
		// reference balance. At the first review 185k is left, which is a 21.6%
		// higher rate, so spending is cut 10% to 36k.
		const balances = guardrailsYearEndBalances(
			{ fromAge: 60, toAge: 65, yearlyAmount: 45_000 },
			200_000,
			7
		);
		expect(balances[4]).toBeCloseTo(225_000, 4);
		expect(balances[5]).toBeCloseTo(185_000, 4);
		expect(balances[6]).toBeCloseTo(149_000, 4);
	});

	it('keeps guardrails steady while a pension without indexation falls behind', () => {
		// With zero real growth the 1M portfolio only pays the slowly widening gap, so it stays
		// inside the band and spending must match the plan in every year.
		const pension = { fromAge: 60, toAge: 80, yearlyAmount: 41_000, inflationAdjusted: false };
		const rates = { annualReturn: 0.02, annualInflation: 0.02 };
		const balances = guardrailsYearEndBalances(pension, 1_000_000, 20, rates);

		let expected = 1_000_000;
		let priceLevel = 1;
		for (let month = 0; month < 240; month++) {
			expected += (41_000 / priceLevel - 40_000) / 12;
			priceLevel *= 1.02 ** (1 / 12);
		}
		expect(expected).toBeGreaterThan(850_000);
		expect(balances[19]).toBeCloseTo(expected, 2);
	});

	// 41k income covers the plan to 65, leaving 105k. The later 1M is part of the plan, so
	// spending must not climb towards the 56k ceiling. When it lands in or soon after the month
	// the income ends, spending stays at 40k. When it is a year away, the first review sees 65k
	// left of 105k and makes one ordinary 10% cut to 36k.
	it.each([
		{ age: 65, spentAfter65: 5 * 40_000 },
		{ age: 65.5, spentAfter65: 5 * 40_000 },
		{ age: 66, spentAfter65: 40_000 + 4 * 36_000 }
	])(
		'does not raise guardrails spending after a planned lump sum at $age',
		({ age, spentAfter65 }) => {
			const balances = guardrailsYearEndBalances(
				{ fromAge: 60, toAge: 65, yearlyAmount: 41_000 },
				100_000,
				10,
				{ lumpSum: { age, amount: 1_000_000 } }
			);
			expect(balances[9]).toBeCloseTo(1_105_000 - spentAfter65, 4);
		}
	);

	it('does not treat saved surplus income as portfolio growth under guardrails', () => {
		// Guardrails start at 62 with 62k. After a year without income, 40k a year is saved to
		// 70, which moves the reference to 342k while the portfolio holds 302k. Spending stays
		// at 40k that year. At 71 the portfolio is 282k, a 21% higher rate, so the 20k funded by
		// the portfolio is cut to 18k.
		const balances = guardrailsYearEndBalances(
			[
				{ fromAge: 60, toAge: 62, yearlyAmount: 41_000 },
				{ fromAge: 63, toAge: 70, yearlyAmount: 80_000 },
				{ fromAge: 70, toAge: 72, yearlyAmount: 20_000 }
			],
			60_000,
			12
		);
		expect(balances[9]).toBeCloseTo(302_000, 4);
		expect(balances[10]).toBeCloseTo(282_000, 4);
		expect(balances[11]).toBeCloseTo(264_000, 4);
	});

	// Above, exactly at, and inside the 1.4x ceiling, then income equal to the plan. The
	// second used to divide zero by zero.
	it.each([60_000, 56_000, 50_000, 40_000])(
		'resumes planned guardrails spending after a %i temporary income',
		(yearlyAmount) => {
			const balances = guardrailsYearEndBalances(
				{ fromAge: 61, toAge: 64, yearlyAmount },
				10_000_000,
				5
			);
			expect(balances[3] - balances[4]).toBeCloseTo(40_000, 4);
		}
	);

	it.each(['guardrails', 'percentOfPortfolio'] as const)(
		'normalises reversed spending bounds for %s',
		(kind) => {
			const input = stressedInput({
				kind,
				spendingFloor: 1.2,
				spendingCeiling: 0.8
			});
			input.currentSavings = 1_000_000;

			const result = runMonteCarloSimulation(input, spending, [], [], 24, 0);
			expect(Number.isFinite(result.stats.finalMedian)).toBe(true);
		}
	);

	it('values delayed and temporary retirement income on its actual schedule', () => {
		const input = stressedInput({ kind: 'fixed' });
		const delayedPension: IncomeSource[] = [
			{
				id: 'delayed',
				label: 'Delayed pension',
				fromAge: 61,
				toAge: 90,
				yearlyAmount: 30_000,
				inflationAdjusted: true
			}
		];
		const temporaryIncome: IncomeSource[] = [
			{
				id: 'temporary',
				label: 'Temporary income',
				fromAge: 60,
				toAge: 61,
				yearlyAmount: 40_000,
				inflationAdjusted: true
			}
		];

		const delayed = runMonteCarloSimulation(
			input,
			spending,
			delayedPension,
			[],
			months,
			retireMonth
		);
		const temporary = runMonteCarloSimulation(
			input,
			spending,
			temporaryIncome,
			[],
			months,
			retireMonth
		);

		expect(delayed.stats.fiTargetSWR).toBeGreaterThan(250_000);
		expect(delayed.stats.fiTargetSWR).toBeLessThan(1_000_000);
		expect(temporary.stats.fiTargetSWR).toBeGreaterThan(0);
		expect(temporary.stats.fiTargetSWR).toBeLessThan(1_000_000);
	});
});

describe('runMonteCarloSimulation smoke', () => {
	it('returns stable output shape and sane median with seed', async () => {
		const input: RetirementInput = {
			currentAge: 35,
			retirementAge: 50,
			simulateUntilAge: 65,
			currentSavings: 250000,
			meanReturn: 0.07,
			returnVariability: 0.16,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: -0.1,
			inflationMean: 0.02,
			inflationVariability: 0.02,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			annualFeePercent: 0.005,
			taxOnGainsPercent: 0.15,
			safeWithdrawalRate: 0.04,
			simulations: 500,
			seed: 20260227,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.09,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.24
			},
			historicalAnnualReturns: [
				0.14, 0.1, 0.08, 0.18, -0.22, 0.07, 0.03, -0.15, 0.12, 0.11, 0.06, 0.09, -0.2, 0.16, 0.05,
				0.04, 0.13, -0.12, 0.1, 0.08, 0.09, 0.07, -0.18, 0.15, 0.1
			],
			historicalMonthlyReturns: undefined
		};

		const spendingPeriods: SpendingPeriod[] = [
			{
				id: 'sp-default',
				label: 'Living expenses',
				fromAge: 35,
				toAge: 65,
				yearlyAmount: 28000,
				inflationAdjusted: true
			}
		];
		const incomeSources: IncomeSource[] = [
			{
				id: 'is-default',
				label: 'Salary',
				fromAge: 35,
				toAge: 50,
				yearlyAmount: 55000,
				inflationAdjusted: true
			},
			{
				id: 'is-pension',
				label: 'Pension',
				fromAge: 60,
				toAge: 65,
				yearlyAmount: 12000,
				inflationAdjusted: true
			}
		];

		const months = (input.simulateUntilAge - input.currentAge) * 12;
		const retireMonth = (input.retirementAge - input.currentAge) * 12;

		await ensureWasm();
		const result = run_monte_carlo(input, spendingPeriods, incomeSources, [], months, retireMonth);

		expect(result.simCount).toBeGreaterThanOrEqual(400);
		expect(result.simulation.months).toBe(months);
		expect(result.simulation.percentiles.p50.length).toBe(months);
		expect(result.simulation.percentiles.p05.length).toBe(months);
		expect(result.stats.successProbability).toBeGreaterThanOrEqual(0);
		expect(result.stats.successProbability).toBeLessThanOrEqual(1);
		expect(result.stats.finalMedian).toBeGreaterThan(0);
	});
});

describe('parametric inflation stays in a positive-price domain', () => {
	// Cornish-Fisher scores are cubic in the normal draw and therefore unbounded, so a large
	// entered volatility used to reach `1 + i <= 0`. The evaluator divides balances by that
	// factor and deflates nominal cashflows by its running product, so crossing zero produced
	// infinities and sign-flipped pensions rather than a merely pessimistic scenario.
	function volatileInflationInput(): RetirementInput {
		return {
			simulationMode: 'parametric',
			currentAge: 40,
			retirementAge: 55,
			simulateUntilAge: 85,
			currentSavings: 400_000,
			meanReturn: 0.06,
			returnVariability: 0.15,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: 0,
			inflationMean: 0.02,
			inflationVariability: 3, // 300pp annual std — far past anything the UI now accepts
			inflationSkewness: -1.5,
			inflationKurtosis: 11,
			annualFeePercent: 0.004,
			taxOnGainsPercent: 0.15,
			safeWithdrawalRate: 0.04,
			simulations: 200,
			seed: 20260803,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.09,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.24
			},
			historicalAnnualReturns: [],
			historicalMonthlyReturns: undefined
		};
	}

	const spendingPeriods: SpendingPeriod[] = [
		{
			id: 'sp',
			label: 'Living expenses',
			fromAge: 40,
			toAge: 85,
			yearlyAmount: 30_000,
			inflationAdjusted: true
		}
	];
	// Nominal, so it is deflated by the realized inflation index — the term that inverts if
	// the index is allowed to go negative.
	const incomeSources: IncomeSource[] = [
		{
			id: 'is-pension',
			label: 'Pension',
			fromAge: 67,
			toAge: 85,
			yearlyAmount: 18_000,
			inflationAdjusted: false
		}
	];

	it('keeps the TypeScript engine finite under extreme entered volatility', () => {
		const input = volatileInflationInput();
		const months = (input.simulateUntilAge - input.currentAge) * 12;
		const result = runMonteCarloSimulation(
			input,
			spendingPeriods,
			incomeSources,
			[],
			months,
			(input.retirementAge - input.currentAge) * 12
		);

		expect(Number.isFinite(result.stats.finalMedian)).toBe(true);
		expect(Number.isFinite(result.stats.fiTargetP95)).toBe(true);
		expect(result.stats.successProbability).toBeGreaterThanOrEqual(0);
		expect(result.stats.successProbability).toBeLessThanOrEqual(1);
		expect(result.simulation.percentiles.p50.every(Number.isFinite)).toBe(true);
		expect(result.simulation.percentiles.p05.every((b: number) => b >= 0)).toBe(true);
		expect(
			result.simulation.percentiles.p05.every(
				(value: number, index: number) => value <= result.simulation.percentiles.p10[index]
			)
		).toBe(true);
	});

	it('keeps the Rust engine finite under extreme entered volatility', async () => {
		const input = volatileInflationInput();
		const months = (input.simulateUntilAge - input.currentAge) * 12;

		await ensureWasm();
		const result = run_monte_carlo(
			input,
			spendingPeriods,
			incomeSources,
			[],
			months,
			(input.retirementAge - input.currentAge) * 12
		);

		expect(Number.isFinite(result.stats.finalMedian)).toBe(true);
		expect(Number.isFinite(result.stats.fiTargetP95)).toBe(true);
		expect(result.stats.successProbability).toBeGreaterThanOrEqual(0);
		expect(result.stats.successProbability).toBeLessThanOrEqual(1);
		expect(result.simulation.percentiles.p50.every(Number.isFinite)).toBe(true);
	});
});

describe('sequence-risk summary consumes retirement-relative years', () => {
	const postReturns = [0.04, 0.02, 0.0, -0.02, -0.04];
	const series = postReturns.map((post) => Array(10).fill(post));
	// Final balance encodes the sim index so we can tell which path landed in which bucket.
	const finalBalances = [100, 200, 300, 400, 500];
	const depletedFlags = [false, false, false, false, false];

	it('starts its first annual bucket at a fractional retirement month', () => {
		const factors = [...Array(6).fill(2), ...Array(12).fill(1.01), ...Array(3).fill(0.99)];
		const annual = annualizePostRetirementGrowthFactors(factors, 6);

		expect(annual).toHaveLength(2);
		expect(annual[0]).toBeCloseTo(1.01 ** 12 - 1, 12);
		expect(annual[1]).toBeCloseTo(0.99 ** 3 - 1, 12);
	});

	it('buckets on the first post-retirement decade', () => {
		const buckets = buildSequenceRiskSummary(series, finalBalances, depletedFlags);

		expect(buckets).toHaveLength(5);
		expect(buckets[0].earlyYearsMeanReturn).toBeCloseTo(-0.04, 12);
		expect(buckets[0].endingMedian).toBe(500);
		expect(buckets[4].earlyYearsMeanReturn).toBeCloseTo(0.04, 12);
		expect(buckets[4].endingMedian).toBe(100);
	});

	it('returns no buckets when there is no post-retirement period', () => {
		expect(buildSequenceRiskSummary([[], [], [], [], []], finalBalances, depletedFlags)).toEqual(
			[]
		);
	});
});

describe('already-retired mode', () => {
	function retiredInput(overrides: Partial<RetirementInput> = {}): RetirementInput {
		return {
			simulationMode: 'historical',
			currentAge: 66,
			retirementAge: 66,
			simulateUntilAge: 90,
			currentSavings: 900000,
			meanReturn: 0.06,
			returnVariability: 0.14,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: -0.1,
			inflationMean: 0.02,
			inflationVariability: 0.015,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			annualFeePercent: 0.004,
			taxOnGainsPercent: 0.15,
			safeWithdrawalRate: 0.04,
			simulations: 400,
			seed: 5150,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.09,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.24
			},
			historicalAnnualReturns: [
				0.14, 0.1, 0.08, 0.18, -0.22, 0.07, 0.03, -0.15, 0.12, 0.11, 0.06, 0.09, -0.2, 0.16, 0.05,
				0.04, 0.13, -0.12, 0.1, 0.08, 0.09, 0.07, -0.18, 0.15, 0.1
			],
			...overrides
		};
	}

	const retiredSpending: SpendingPeriod[] = [
		{
			id: 'sp-default',
			label: 'Living',
			fromAge: 66,
			toAge: 90,
			yearlyAmount: 40000,
			inflationAdjusted: true
		}
	];
	// No 'is-default' salary row: the UI drops it in this mode, and so must anything that
	// claims to reproduce what the engine is actually given.
	const retiredIncome: IncomeSource[] = [
		{
			id: 'is-pension',
			label: 'Pension',
			fromAge: 67,
			toAge: 90,
			yearlyAmount: 14000,
			inflationAdjusted: true
		}
	];

	it('treats equal current and retirement ages as already retired', () => {
		expect(isAlreadyRetired({ currentAge: 66, retirementAge: 66 })).toBe(true);
		expect(isAlreadyRetired({ currentAge: 66, retirementAge: 67 })).toBe(false);
	});

	it('validates an equal-age plan and yields retireMonth 0', () => {
		const validated = validateSimulationInputs(retiredInput(), retiredSpending);

		expect(validated.error).toBeUndefined();
		expect(validated.retireMonth).toBe(0);
		expect(validated.months).toBe(24 * 12);
	});

	it('still rejects a retirement age before the current age', () => {
		const validated = validateSimulationInputs(
			retiredInput({ retirementAge: 60 }),
			retiredSpending
		);

		expect(validated.error).toBeTruthy();
		expect(validated.months).toBe(0);
	});

	it('rejects a plan that ends at or before the retirement date', () => {
		// Left to run, these produce a P95 target of 0: the replay starts past the end of the
		// tape, finds every path solvent at zero capital, and the cards report a target already
		// cleared with full confidence. The same one-year rule as the horizon check applies.
		for (const retirementAge of [90, 91, 89.5]) {
			const validated = validateSimulationInputs(
				retiredInput({ currentAge: 66, retirementAge, simulateUntilAge: 90 }),
				retiredSpending
			);

			expect(validated.error).toBeTruthy();
			expect(validated.months).toBe(0);
		}

		// Exactly one year of drawdown is still a plan, and still passes.
		const boundary = validateSimulationInputs(
			retiredInput({ currentAge: 66, retirementAge: 89, simulateUntilAge: 90 }),
			retiredSpending
		);
		expect(boundary.error).toBeUndefined();
		expect(boundary.retireMonth).toBe(23 * 12);
	});

	it('collapses the ruin surface to a single retirement-age column', () => {
		const input = retiredInput();
		const { months, retireMonth } = validateSimulationInputs(input, retiredSpending);
		const { stats } = runMonteCarloSimulation(
			input,
			retiredSpending,
			retiredIncome,
			[],
			months,
			retireMonth
		);

		expect(stats.ruinSurface.retirementAges).toEqual([66]);
		expect(stats.ruinSurface.spendingMultipliers).toHaveLength(9);
		// Still nine spending rows, now one cell wide — the axis that survived.
		expect(stats.ruinSurface.ruinProbabilities).toHaveLength(9);
		for (const row of stats.ruinSurface.ruinProbabilities) {
			expect(row).toHaveLength(1);
		}
		// Ruin can only get worse as spending scales up.
		const byMultiplier = stats.ruinSurface.ruinProbabilities.map((row) => row[0]);
		for (let index = 1; index < byMultiplier.length; index++) {
			expect(byMultiplier[index]).toBeGreaterThanOrEqual(byMultiplier[index - 1]);
		}
	});

	it('reports today’s capital as the portfolio at retirement', () => {
		const input = retiredInput();
		const { months, retireMonth } = validateSimulationInputs(input, retiredSpending);
		const { stats } = runMonteCarloSimulation(
			input,
			retiredSpending,
			retiredIncome,
			[],
			months,
			retireMonth
		);

		expect([stats.retireLow, stats.retireMedian, stats.retireHigh]).toEqual([
			input.currentSavings,
			input.currentSavings,
			input.currentSavings
		]);
	});

	it('reports a required starting capital instead of a degenerate P95 balance target', () => {
		const input = retiredInput();
		const { months, retireMonth } = validateSimulationInputs(input, retiredSpending);
		const { stats } = runMonteCarloSimulation(
			input,
			retiredSpending,
			retiredIncome,
			[],
			months,
			retireMonth
		);

		// The old construction would have landed within a percent or two of current savings,
		// because that is all the retirement balances contain. This one is an independent
		// number: it must not simply echo the capital held.
		expect(stats.fiTargetP95).toBeGreaterThan(0);
		expect(Math.abs(stats.fiTargetP95 / input.currentSavings - 1)).toBeGreaterThan(0.02);

		// Coast FIRE has nothing left to stop.
		expect(stats.coastAge).toBeNull();

		// The FI probabilities are a settled comparison, not a distribution.
		expect([0, 1]).toContain(stats.fiProbabilityP95);
		expect([0, 1]).toContain(stats.fiProbabilitySWR);
		expect(stats.fiProbabilityP95).toBe(input.currentSavings >= stats.fiTargetP95 ? 1 : 0);
	});

	it('holds an accumulating plan on the original P95 construction', () => {
		const input = retiredInput({ currentAge: 50, retirementAge: 66 });
		// 30k rather than 40k of spending. At 40k this plan lands at ~89.8% success, so Coast
		// FIRE is legitimately unreachable and reports null — which tests nothing about the
		// accumulating branch. The 40k figure was calibrated against the annual-mode regime
		// weighting bias (TODO 0.16), which inflated returns; with the pools now weighted by
		// their own detected labels the engine reproduces this pool's 4.32% mean exactly.
		const spending: SpendingPeriod[] = [
			{
				id: 'sp-default',
				label: 'Living',
				fromAge: 50,
				toAge: 90,
				yearlyAmount: 30000,
				inflationAdjusted: true
			}
		];
		const income: IncomeSource[] = [
			{
				id: 'is-default',
				label: 'Salary',
				fromAge: 50,
				toAge: 66,
				yearlyAmount: 70000,
				inflationAdjusted: true
			},
			...retiredIncome
		];
		const { months, retireMonth } = validateSimulationInputs(input, spending);
		const { stats } = runMonteCarloSimulation(input, spending, income, [], months, retireMonth);

		expect(retireMonth).toBe(16 * 12);
		// Full retirement-age sweep and a live Coast FIRE age: the two outputs the
		// already-retired branches switch off.
		expect(stats.ruinSurface.retirementAges.length).toBeGreaterThan(1);
		// Not merely non-null: a live Coast FIRE age strictly inside the accumulation window,
		// which is only meaningful while there are contributions left to stop.
		expect(stats.coastAge).not.toBeNull();
		expect(stats.coastAge!).toBeGreaterThan(input.currentAge);
		expect(stats.coastAge!).toBeLessThan(input.retirementAge);
		// The P95 target is now an independent retirement-boundary capital replay, not a
		// threshold selected from this plan's accumulation balances.
		expect(stats.fiTargetP95).toBeGreaterThan(0);
		expect(Number.isFinite(stats.fiTargetP95)).toBe(true);
	});
});

describe('findRequiredCapitalAtMonth', () => {
	// Two paths: one that grows, one that shrinks. Deterministic, so the answer is a fact
	// about the flows rather than a sampling artefact.
	const months = 24;
	const pathTapes = [
		{ assetReturns: new Float64Array(months).fill(0.01), inflationRates: new Float64Array(months) },
		{ assetReturns: new Float64Array(months).fill(-0.01), inflationRates: new Float64Array(months) }
	];
	const noIncome = new Float64Array(months);
	const noLumpSums = new Float64Array(months);
	const strategy = { kind: 'fixed' as const };

	function required(spendPerMonth: number, target: number, income = noIncome): number {
		const spending = new Float64Array(months).fill(spendPerMonth);
		return findRequiredCapitalAtMonth(
			pathTapes,
			{
				monthlyRealIncomeFlow: income,
				monthlyNominalIncomeFlow: new Float64Array(months),
				monthlyRealSpendingFlow: spending,
				monthlyNominalSpendingFlow: new Float64Array(months),
				lumpSumByMonth: noLumpSums
			},
			pathTapes.length,
			months,
			strategy,
			0,
			0,
			target,
			10000,
			0,
			0
		);
	}

	it('returns zero when income alone outruns spending on every path', () => {
		// Strictly greater, not equal: the replay counts a balance of exactly zero as ruin, so
		// break-even flows starting from nothing do not survive.
		const income = new Float64Array(months).fill(1200);
		expect(required(1000, 1, income)).toBe(0);
	});

	it('needs more capital to survive both paths than to survive the better one', () => {
		// 50% target only has to satisfy the growing path; 100% must also carry the shrinking
		// one, which sells into a falling market the whole way.
		const lenient = required(1000, 0.5);
		const strict = required(1000, 1);

		expect(lenient).toBeGreaterThan(0);
		expect(strict).toBeGreaterThan(lenient);
	});

	it('is monotone in spending', () => {
		expect(required(2000, 1)).toBeGreaterThan(required(1000, 1));
	});

	it('lands close enough that one more euro of capital flips the outcome', () => {
		const capital = required(1000, 1);
		const spending = new Float64Array(months).fill(1000);
		const ruinAt = (start: number) =>
			findRequiredCapitalAtMonth(
				pathTapes,
				{
					monthlyRealIncomeFlow: noIncome,
					monthlyNominalIncomeFlow: new Float64Array(months),
					monthlyRealSpendingFlow: spending,
					monthlyNominalSpendingFlow: new Float64Array(months),
					lumpSumByMonth: noLumpSums
				},
				pathTapes.length,
				months,
				strategy,
				0,
				0,
				1,
				start,
				0,
				0
			);

		// Bracketing from either side converges on the same answer to the stated tolerance.
		expect(ruinAt(10)).toBeCloseTo(capital, -1);
		expect(ruinAt(1_000_000)).toBeCloseTo(capital, -1);
	});

	it('does not return an unverified bracket for an impossible target', () => {
		expect(() => required(1000, 1.01)).toThrow(/between 0 and 1/);
	});

	it('continues beyond the old 24-doubling cap until the bound is verified', () => {
		const capital = required(1e12, 1);
		expect(Number.isFinite(capital)).toBe(true);
		expect(capital).toBeGreaterThan(10_000 * 2 ** 24);
	});
});

describe('moment targeting hits the requested annual moments', () => {
	// TODO 0.15: the monthly targets fed to the retargeting transform must be the ones whose
	// 12-fold compounding reproduces the requested *annual* moments. The old M/12 and
	// S/sqrt(12) were log-scale intuition applied to arithmetic returns and overshot both.
	const targets: Array<[number, number]> = [
		[0.05, 0.15],
		[0.07, 0.18],
		[0.03, 0.1],
		[0.0, 0.2],
		[-0.02, 0.05]
	];

	it('round-trips: compounding the monthly targets reproduces the annual targets', () => {
		for (const [annualMean, annualStd] of targets) {
			const { mean, std } = monthlyTargetsForAnnualMoments(annualMean, annualStd);

			// Independent months: E[prod] = prod(E), so these identities need no normality.
			const compoundedMean = (1 + mean) ** 12 - 1;
			const compoundedVar = (std ** 2 + (1 + mean) ** 2) ** 12 - (1 + annualMean) ** 2;

			expect(compoundedMean).toBeCloseTo(annualMean, 12);
			expect(Math.sqrt(Math.max(0, compoundedVar))).toBeCloseTo(annualStd, 12);
		}
	});

	it('differs from the naive scaling by the documented amount', () => {
		const { mean, std } = monthlyTargetsForAnnualMoments(0.05, 0.15);
		// Naive would be 0.05/12 = 0.41667% and 0.15/sqrt(12) = 4.3301%.
		expect(mean).toBeLessThan(0.05 / 12);
		expect(std).toBeLessThan(0.15 / Math.sqrt(12));
		expect(mean * 100).toBeCloseTo(0.4074, 3);
		expect(std * 100).toBeCloseTo(4.1216, 3);

		// The naive monthly targets compound to the overshoot recorded in README §4.4.
		const naiveMean = 0.05 / 12;
		const naiveStd = 0.15 / Math.sqrt(12);
		expect(((1 + naiveMean) ** 12 - 1) * 100).toBeCloseTo(5.1162, 3);
		expect(
			Math.sqrt((naiveStd ** 2 + (1 + naiveMean) ** 2) ** 12 - (1 + naiveMean) ** 24) * 100
		).toBeCloseTo(15.7826, 3);
	});

	it('falls back to naive scaling for a degenerate gross return', () => {
		// No real 12th root of a non-positive gross return; must not emit NaN.
		const wiped = monthlyTargetsForAnnualMoments(-1.5, 0.2);
		expect(Number.isFinite(wiped.mean)).toBe(true);
		expect(Number.isFinite(wiped.std)).toBe(true);
		expect(wiped.mean).toBeCloseTo(-1.5 / 12, 12);

		const nan = monthlyTargetsForAnnualMoments(0.05, Number.NaN);
		expect(Number.isFinite(nan.mean)).toBe(true);
		expect(nan.std).toBe(0);
	});
});

describe('payload validation', () => {
	function baseInput(overrides: Partial<RetirementInput> = {}): RetirementInput {
		return {
			simulationMode: 'historical',
			currentAge: 35,
			retirementAge: 60,
			simulateUntilAge: 90,
			currentSavings: 100000,
			meanReturn: 0.06,
			returnVariability: 0.14,
			returnSkewness: 0,
			returnKurtosis: 3,
			equityBondCorrelation: -0.1,
			inflationMean: 0.02,
			inflationVariability: 0.015,
			inflationSkewness: 0,
			inflationKurtosis: 3,
			annualFeePercent: 0.004,
			taxOnGainsPercent: 0.15,
			safeWithdrawalRate: 0.04,
			simulations: 400,
			seed: 5150,
			regimeModel: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				growthMean: 0.09,
				growthStd: 0.14,
				crisisMean: -0.12,
				crisisStd: 0.24
			},
			...overrides
		};
	}

	const spending = (overrides: Partial<SpendingPeriod> = {}): SpendingPeriod[] => [
		{
			id: 'sp-default',
			label: 'Living expenses',
			fromAge: 35,
			toAge: 90,
			yearlyAmount: 32000,
			inflationAdjusted: true,
			...overrides
		}
	];

	it('accepts a well-formed payload', () => {
		const validated = validateSimulationInputs(baseInput(), spending(), []);
		expect(validated.error).toBeUndefined();
		expect(validated.months).toBe(55 * 12);
		expect(validated.retireMonth).toBe(25 * 12);
	});

	it('rejects a negative expense instead of treating it as income', () => {
		// `balance += income - spending`, so a negative expense pays into the portfolio and the
		// run stays finite and plausible — the whole reason this has to fail at the boundary.
		const validated = validateSimulationInputs(baseInput(), spending({ yearlyAmount: -50000 }), []);

		expect(validated.error).toMatch(/negative yearly amount/i);
		expect(validated.error).toContain('Living expenses');
		expect(validated.months).toBe(0);
		expect(validated.retireMonth).toBe(0);
	});

	it('rejects a negative income source', () => {
		const income: IncomeSource[] = [
			{ id: 'is-default', label: 'Salary', fromAge: 35, toAge: 60, yearlyAmount: -1000 }
		];
		const validated = validateSimulationInputs(baseInput(), spending(), income);

		expect(validated.error).toMatch(/negative yearly amount/i);
		expect(validated.months).toBe(0);
	});

	it('rejects a reversed age range', () => {
		const validated = validateSimulationInputs(
			baseInput(),
			spending({ fromAge: 70, toAge: 50 }),
			[]
		);

		expect(validated.error).toMatch(/ends before it starts/i);
		expect(validated.months).toBe(0);
	});

	it('rejects an empty or out-of-horizon expense period', () => {
		expect(
			validateSimulationInputs(baseInput(), spending({ fromAge: 70, toAge: 70 }), []).error
		).toMatch(/empty period/i);
		expect(
			validateSimulationInputs(baseInput(), spending({ fromAge: 91, toAge: 92 }), []).error
		).toMatch(/outside the planning horizon/i);
	});

	it('rejects invalid one-time events while preserving signed amounts', () => {
		const validNegativeEvent = [{ id: 'cost', label: 'Renovation', age: 55, amount: -50_000 }];
		expect(
			validateSimulationInputs(baseInput(), spending(), [], validNegativeEvent).error
		).toBeUndefined();
		expect(
			validateSimulationInputs(
				baseInput(),
				spending(),
				[],
				[{ id: 'bad', label: 'Mystery', age: null as unknown as number, amount: 1000 }]
			).error
		).toMatch(/age.*must be a number/i);
		expect(
			validateSimulationInputs(
				baseInput(),
				spending(),
				[],
				[{ id: 'late', label: 'Late gift', age: 90, amount: 1000 }]
			).error
		).toMatch(/outside the planning horizon/i);
	});

	it('rejects unsupported portfolio and parametric assumptions', () => {
		for (const overrides of [
			{ currentSavings: -1 },
			{ returnVariability: -0.1 },
			{ returnKurtosis: 0.5 },
			{ inflationVariability: 0.6 },
			{ equityBondCorrelation: 2 },
			{ annualFeePercent: Number.NaN },
			{ safeWithdrawalRate: 0 },
			{ simulations: 1_000_001 },
			{ regimeModel: { ...baseInput().regimeModel, stayGrowth: 2 } },
			{ historicalAnnualReturns: [0.1, Number.NaN] },
			{ historicalMonthlyReturns: [0.01], historicalMonthlyInflation: [0.002, 0.003] }
		]) {
			const validated = validateSimulationInputs(baseInput(overrides), spending(), []);
			expect(validated.error).toBeTruthy();
			expect(validated.months).toBe(0);
		}
	});

	it('rejects an unsafe payload at the Wasm boundary too', async () => {
		await ensureWasm();
		const input = baseInput();
		expect(() =>
			run_monte_carlo(input, spending({ yearlyAmount: -1 }), [], [], 55 * 12, 25 * 12)
		).toThrow();
		expect(() => run_monte_carlo(input, spending(), [], [], 1, 0)).toThrow();
	});

	it('allows a zero-length range, which is how already-retired encodes the salary row', () => {
		const income: IncomeSource[] = [
			{ id: 'is-default', label: 'Salary', fromAge: 60, toAge: 60, yearlyAmount: 65000 }
		];
		expect(validateSimulationInputs(baseInput(), spending(), income).error).toBeUndefined();
	});

	it.each([
		['currentAge', 'NaN', { currentAge: Number.NaN }],
		['simulateUntilAge', 'NaN', { simulateUntilAge: Number.NaN }],
		['retirementAge', 'NaN', { retirementAge: Number.NaN }],
		['currentAge', 'null', { currentAge: null as unknown as number }],
		['simulateUntilAge', 'null', { simulateUntilAge: null as unknown as number }],
		['currentAge', 'undefined', { currentAge: undefined as unknown as number }]
	])('rejects a %s of %s', (_field, _kind, overrides) => {
		// NaN makes every ordering guard false; null coerces to 0 and would silently plan from
		// birth. Both used to return a payload the worker accepted.
		const validated = validateSimulationInputs(baseInput(overrides), spending(), []);

		expect(validated.error).toBeTruthy();
		expect(validated.months).toBe(0);
		expect(validated.retireMonth).toBe(0);
	});

	it('never returns a non-finite month count', () => {
		for (const overrides of [
			{ currentAge: Number.NaN },
			{ simulateUntilAge: Number.POSITIVE_INFINITY },
			{ retirementAge: Number.NaN }
		]) {
			const { months, retireMonth } = validateSimulationInputs(
				baseInput(overrides),
				spending(),
				[]
			);
			expect(Number.isFinite(months)).toBe(true);
			expect(Number.isFinite(retireMonth)).toBe(true);
		}
	});

	it('rejects a non-finite amount or age on a row', () => {
		expect(
			validateSimulationInputs(baseInput(), spending({ yearlyAmount: Number.NaN }), []).error
		).toMatch(/must be a number/i);
		expect(
			validateSimulationInputs(baseInput(), spending({ toAge: null as unknown as number }), [])
				.error
		).toMatch(/must both be numbers/i);
	});

	it('stays backwards compatible when no income sources are passed', () => {
		expect(validateSimulationInputs(baseInput(), spending()).error).toBeUndefined();
	});
});
