<script lang="ts">
	import { asset } from '$app/paths';
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import type { PlotlyApi } from './plotly';
	import type { CurrencyOption } from './plannerTypes';
	import { createSimulationWorker } from './workerHelper';
	import { randomId } from './randomId';
	import type {
		WorkerInputMessage,
		WorkerResultMessage,
		WorkerErrorMessage,
		WorkerProgressMessage
	} from './retirementWorker';
	import {
		spendingAtAge,
		isAlreadyRetired,
		validateSimulationInputs,
		DEFAULT_WITHDRAWAL_STRATEGY,
		type IncomeSource,
		type LumpSumEvent,
		type RetirementInput,
		type SimulationResult,
		type SpendingPeriod,
		type SummaryStats
	} from './retirementEngine';
	import {
		blendPortfolioMetrics as calcBlendPortfolioMetrics,
		buildPortfolioHistoricalMonthlySeries as calcBuildPortfolioHistoricalMonthlySeries,
		buildCurrentConditionsMetrics as calcBuildCurrentConditionsMetrics,
		buildHistoricalAnnualInflation as calcBuildHistoricalAnnualInflation,
		estimateRealReturnShape as calcEstimateRealReturnShape,
		buildPortfolioHistoricalReturns as calcBuildPortfolioHistoricalReturns,
		buildRegimeModelFromPortfolio as calcBuildRegimeModelFromPortfolio,
		clamp,
		estimateEquityBondCorrelation as calcEstimateEquityBondCorrelation,
		getAllocationSplit as calcGetAllocationSplit,
		getHistoricalInvestmentMetrics as calcGetHistoricalInvestmentMetrics,
		normalCdf as calcNormalCdf,
		summarizeSeriesDistribution as calcSummarizeSeriesDistribution
	} from './calculations';
	import PlannerInputPanel from './components/PlannerInputPanel.svelte';
	import PlannerDiagnostics from './components/PlannerDiagnostics.svelte';
	import PlannerOutputCards from './components/PlannerOutputCards.svelte';
	import PlannerSecondaryPlot from './components/PlannerSecondaryPlot.svelte';
	import PlannerTimelinePlot from './components/PlannerTimelinePlot.svelte';
	import { buildActionableRecommendations } from './actionableHeadline';
	import { additionalIncomeDefaults } from './incomeDefaults';
	import { SHARE_INPUT_SCALARS, decodeShareHash, parseShareState, toBase64Url } from './shareState';
	import { withLocalizedLabel } from './defaultRowLabels';
	import LanguageSwitcher from './components/LanguageSwitcher.svelte';
	import { m } from './paraglide/messages';
	import { applyLocale, currentLocale, type Locale } from './i18n.svelte';
	import {
		parseLocalizedDecimal,
		parseLocalizedNumber,
		parseLocalizedPercent
	} from './numberInput';
	import './retirement.css';

	// ─── Types ──────────────────────────────────────────────────────────────────

	type SourceLink = { label: string; url: string };

	type MetricReference = {
		mean: number;
		std: number;
		summaryPeriod: string;
		range25: string;
		range50: string;
		sources: SourceLink[];
	};

	type AllocationSplit = {
		stocks: number;
		bonds: number;
		bank: number;
	};

	type InvestmentMetricInputs = {
		stockMean: number;
		stockStd: number;
		stockSkew: number;
		stockKurt: number;
		bondMean: number;
		bondStd: number;
		bondSkew: number;
		bondKurt: number;
		bankMean: number;
		bankStd: number;
		bankSkew: number;
		bankKurt: number;
	};

	type AssumptionReference = {
		region: string;
		stockMetric: MetricReference;
		bondMetric: MetricReference;
		bankMetric: MetricReference;
		inflationMetric: MetricReference;
		regimeTemplate: RegimeTemplate;
	};

	type HistoricalMoments = {
		arithmeticMean: number;
		geometricMean: number;
		stdDev: number;
		skewness: number;
		kurtosis: number;
	};

	type RunStatusPhase =
		'idle' | 'running' | 'initializing' | 'progress' | 'almost-done' | 'completed';

	type HistoricalAnnualSeriesRow = {
		year: number;
		equity: number;
		bond: number;
		cash: number;
	};

	type HistoricalMonthlySeriesRow = {
		month: string;
		equity: number;
		bond: number;
		cash: number;
	};

	type HistoricalRegionDataset = {
		code: CurrencyCode;
		label: string;
		years: number[];
		sampleSize: number;
		coverage: string;
		annualCoverage?: string;
		monthlyCoverage?: string;
		assetMoments: {
			equity: HistoricalMoments;
			bond: HistoricalMoments;
			cash: HistoricalMoments;
		};
		annualSeries: HistoricalAnnualSeriesRow[];
		monthlySeries?: HistoricalMonthlySeriesRow[];
	};

	type HistoricalMarketDataset = {
		generatedAt: string;
		methodology: {
			frequency: string;
			annualization: string;
			cash: string;
		};
		regions: Record<CurrencyCode, HistoricalRegionDataset>;
	};

	type RegimeTemplate = {
		stayGrowth: number;
		stayCrisis: number;
		meanSpread: number;
		growthStdMultiplier: number;
		crisisStdMultiplier: number;
	};

	type CurrencyCode = 'USD' | 'EUR' | 'GBP' | 'WORLD';

	type PlannerInput = RetirementInput;

	const DEFAULT_ALLOCATION: AllocationSplit = {
		stocks: 0.6,
		bonds: 0.3,
		bank: 0.1
	};
	const DEFAULT_STOCK_BOUNDARY_PERCENT = Math.round(DEFAULT_ALLOCATION.stocks * 100);
	const DEFAULT_BOND_BOUNDARY_PERCENT = Math.round(
		(DEFAULT_ALLOCATION.stocks + DEFAULT_ALLOCATION.bonds) * 100
	);

	// ─── Currency options ───────────────────────────────────────────────────────

	const CURRENCIES: CurrencyOption[] = $derived.by(() => [
		{
			code: 'WORLD',
			locale: 'en-US',
			symbol: '$',
			buttonLabel: m.currency_world(),
			flagAsset: asset('assets/flags/world.svg')
		},
		{
			code: 'USD',
			locale: 'en-US',
			symbol: '$',
			buttonLabel: m.currency_us(),
			flagAsset: asset('assets/flags/us.svg')
		},
		{
			code: 'GBP',
			locale: 'en-GB',
			symbol: '£',
			buttonLabel: m.currency_uk(),
			flagAsset: asset('assets/flags/uk.svg')
		},
		{
			code: 'EUR',
			locale: 'de-DE',
			symbol: '€',
			buttonLabel: m.currency_eu(),
			flagAsset: asset('assets/flags/eu.svg')
		}
	]);

	const ASSUMPTION_REFERENCES: Record<CurrencyCode, AssumptionReference> = {
		WORLD: {
			region: 'Global market blend',
			stockMetric: {
				mean: 0.082,
				std: 0.17,
				summaryPeriod: 'long-run (approx)',
				range25: '-45% to +33% (approx)',
				range50: '-50% to +50% (approx)',
				sources: [
					{
						label: 'MSCI ACWI index overview (global equities)',
						url: 'https://www.msci.com/indexes/index/892400'
					},
					{
						label: 'FTSE All-World index factsheet (global equities)',
						url: 'https://research.ftserussell.com/Analytics/FactSheets/Home/DownloadSingleIssue?openfile=open&issueName=AWORLDS'
					}
				]
			},
			bondMetric: {
				mean: 0.038,
				std: 0.072,
				summaryPeriod: 'long-run (approx)',
				range25: '-15% to +12% (approx)',
				range50: '-18% to +22% (approx)',
				sources: [
					{
						label: 'Bloomberg Global Aggregate bond index overview',
						url: 'https://www.bloomberg.com/professional/product/indices/bloomberg-fixed-income-indices/'
					},
					{
						label: 'FTSE World Government Bond Index (WGBI) resources',
						url: 'https://www.lseg.com/en/ftse-russell/fixed-income/ftse-world-government-bond-index'
					}
				]
			},
			bankMetric: {
				mean: 0.022,
				std: 0.012,
				summaryPeriod: 'long-run (assumption blend)',
				range25: '-0.5% to +5.5% (approx)',
				range50: '-1.0% to +8.0% (approx)',
				sources: [
					{
						label: 'OECD short-term interest rates dataset (cross-country policy/cash proxy)',
						url: 'https://data.oecd.org/interest/short-term-interest-rates.htm'
					},
					{
						label:
							'Reasoning note: no single investable “world deposit” benchmark exists, so defaults use a conservative blended cash-rate assumption across major economies.',
						url: 'https://www.imf.org/en/Data'
					}
				]
			},
			inflationMetric: {
				mean: 0.027,
				std: 0.024,
				summaryPeriod: 'long-run (approx)',
				range25: '-1.0% to +10.0% (approx)',
				range50: '-1.5% to +14.0% (approx)',
				sources: [
					{
						label: 'World Bank inflation, consumer prices (annual %)',
						url: 'https://data.worldbank.org/indicator/FP.CPI.TOTL.ZG'
					},
					{
						label: 'IMF World Economic Outlook inflation data',
						url: 'https://www.imf.org/en/Publications/WEO'
					}
				]
			},
			regimeTemplate: {
				stayGrowth: 0.9,
				stayCrisis: 0.64,
				meanSpread: 0.13,
				growthStdMultiplier: 0.72,
				crisisStdMultiplier: 1.85
			}
		},
		USD: {
			region: 'United States',
			stockMetric: {
				mean: 0.1,
				std: 0.19,
				summaryPeriod: '50y',
				range25: '-43% to +33% (approx)',
				range50: '-43% to +53% (approx)',
				sources: [
					{
						label: 'S&P 500 historical annual returns (macrotrends)',
						url: 'https://www.macrotrends.net/2526/sp-500-historical-annual-returns'
					},
					{ label: 'FRED S&P 500 index (SP500)', url: 'https://fred.stlouisfed.org/series/SP500' }
				]
			},
			bondMetric: {
				mean: 0.05,
				std: 0.08,
				summaryPeriod: '50y',
				range25: '-13% to +19% (approx)',
				range50: '-15% to +32% (approx)',
				sources: [
					{
						label: 'FRED 10-Year Treasury Constant Maturity (DGS10)',
						url: 'https://fred.stlouisfed.org/series/DGS10'
					},
					{
						label: 'US Treasury historical yield curve data',
						url: 'https://home.treasury.gov/resource-center/data-chart-center/interest-rates'
					}
				]
			},
			bankMetric: {
				mean: 0.02,
				std: 0.01,
				summaryPeriod: '50y',
				range25: '0.0% to +5.5% (approx)',
				range50: '0.0% to +8.5% (approx)',
				sources: [
					{
						label: 'FRED 3-Month Treasury Bill Secondary Market Rate (TB3MS)',
						url: 'https://fred.stlouisfed.org/series/TB3MS'
					},
					{
						label: 'Federal Reserve H.15 selected interest rates',
						url: 'https://www.federalreserve.gov/releases/h15/'
					}
				]
			},
			inflationMetric: {
				mean: 0.03,
				std: 0.03,
				summaryPeriod: '50y',
				range25: '-1.4% to +13.5% (approx)',
				range50: '-2.1% to +14.8% (approx)',
				sources: [
					{ label: 'US CPI inflation (BLS)', url: 'https://www.bls.gov/cpi/' },
					{ label: 'FRED CPIAUCSL', url: 'https://fred.stlouisfed.org/series/CPIAUCSL' }
				]
			},
			regimeTemplate: {
				stayGrowth: 0.92,
				stayCrisis: 0.68,
				meanSpread: 0.16,
				growthStdMultiplier: 0.72,
				crisisStdMultiplier: 1.95
			}
		},
		EUR: {
			region: 'Euro area',
			stockMetric: {
				mean: 0.085,
				std: 0.18,
				summaryPeriod: '50y',
				range25: '-44% to +35% (approx)',
				range50: '-44% to +53% (approx)',
				sources: [
					{
						label: 'STOXX Europe 600 index page',
						url: 'https://www.stoxx.com/index-details?symbol=SXXP'
					},
					{ label: 'MSCI Europe index overview', url: 'https://www.msci.com/indexes/index/990100' }
				]
			},
			bondMetric: {
				mean: 0.036,
				std: 0.07,
				summaryPeriod: '50y',
				range25: '-10% to +13% (approx)',
				range50: '-13% to +21% (approx)',
				sources: [
					{
						label: 'ECB euro area yield curves',
						url: 'https://www.ecb.europa.eu/stats/financial_markets_and_interest_rates/euro_area_yield_curves/html/index.en.html'
					},
					{
						label: 'ECB long-term interest rate statistics',
						url: 'https://www.ecb.europa.eu/stats/macroeconomic_and_sectoral/financial_markets_and_interest_rates/long_term_interest_rates/html/index.en.html'
					}
				]
			},
			bankMetric: {
				mean: 0.018,
				std: 0.009,
				summaryPeriod: '50y',
				range25: '0.0% to +4.0% (approx)',
				range50: '-0.5% to +6.0% (approx)',
				sources: [
					{
						label: 'ECB key ECB interest rates',
						url: 'https://www.ecb.europa.eu/stats/policy_and_exchange_rates/key_ecb_interest_rates/html/index.en.html'
					},
					{
						label: 'Euro short-term rate (€STR)',
						url: 'https://www.ecb.europa.eu/stats/financial_markets_and_interest_rates/euro_short-term_rate/html/index.en.html'
					}
				]
			},
			inflationMetric: {
				mean: 0.022,
				std: 0.022,
				summaryPeriod: '50y',
				range25: '-0.6% to +10.6% (approx)',
				range50: '-0.9% to +15.0% (approx)',
				sources: [
					{
						label: 'Eurostat HICP inflation',
						url: 'https://ec.europa.eu/eurostat/statistics-explained/index.php?title=Inflation_in_the_euro_area'
					},
					{
						label: 'ECB inflation dashboard',
						url: 'https://www.ecb.europa.eu/stats/macroeconomic_and_sectoral/hicp/html/index.en.html'
					}
				]
			},
			regimeTemplate: {
				stayGrowth: 0.89,
				stayCrisis: 0.71,
				meanSpread: 0.15,
				growthStdMultiplier: 0.75,
				crisisStdMultiplier: 1.9
			}
		},
		GBP: {
			region: 'United Kingdom',
			stockMetric: {
				mean: 0.078,
				std: 0.16,
				summaryPeriod: '50y',
				range25: '-31% to +30% (approx)',
				range50: '-48% to +47% (approx)',
				sources: [
					{
						label: 'FTSE 100 overview (LSE)',
						url: 'https://www.londonstockexchange.com/indices/ftse-100'
					},
					{
						label: 'FTSE Russell index resources',
						url: 'https://www.lseg.com/en/ftse-russell/index-series/uk-index-series'
					}
				]
			},
			bondMetric: {
				mean: 0.043,
				std: 0.075,
				summaryPeriod: '50y',
				range25: '-12% to +15% (approx)',
				range50: '-17% to +24% (approx)',
				sources: [
					{
						label: 'Bank of England yield curves',
						url: 'https://www.bankofengland.co.uk/statistics/yield-curves'
					},
					{
						label: 'UK Debt Management Office gilt yields',
						url: 'https://www.dmo.gov.uk/data/gilt-market/'
					}
				]
			},
			bankMetric: {
				mean: 0.021,
				std: 0.012,
				summaryPeriod: '50y',
				range25: '0.0% to +5.0% (approx)',
				range50: '0.0% to +8.0% (approx)',
				sources: [
					{
						label: 'Bank of England Bank Rate history',
						url: 'https://www.bankofengland.co.uk/boeapps/database/Bank-Rate.asp'
					},
					{
						label: 'Bank of England policy and rates',
						url: 'https://www.bankofengland.co.uk/monetary-policy/the-interest-rate-bank-rate'
					}
				]
			},
			inflationMetric: {
				mean: 0.032,
				std: 0.03,
				summaryPeriod: '50y',
				range25: '-0.1% to +11.1% (approx)',
				range50: '-1.2% to +24.2% (approx)',
				sources: [
					{ label: 'ONS CPI', url: 'https://www.ons.gov.uk/economy/inflationandpriceindices' },
					{
						label: 'Bank of England inflation data',
						url: 'https://www.bankofengland.co.uk/monetary-policy/inflation'
					}
				]
			},
			regimeTemplate: {
				stayGrowth: 0.9,
				stayCrisis: 0.67,
				meanSpread: 0.145,
				growthStdMultiplier: 0.74,
				crisisStdMultiplier: 1.88
			}
		}
	};

	// ─── Reactive state ─────────────────────────────────────────────────────────

	// svelte-ignore non_reactive_update
	let Plotly: PlotlyApi | null = null;
	let plotReady = $state(false);
	let realReturnCdfEl: HTMLDivElement | null = $state(null);
	let realReturnRenderFrame: number | null = null;
	let realReturnRenderInFlight = false;
	let realReturnRenderAgain = false;
	let realReturnRenderDestroyed = false;

	let simulation: SimulationResult | null = $state<SimulationResult | null>(null);
	let stats: SummaryStats | null = $state<SummaryStats | null>(null);
	let validationErrorVisible = $state(false);
	let runtimeErrorMessage = $state('');
	let runtimeErrorLocale: Locale | null = $state<Locale | null>(null);
	let running = $state(false);
	let runningProgress = $state(0);
	let runStatusPhase: RunStatusPhase = $state('idle');
	let runningRequestedCount = $state(0);
	const runStatusMessage = $derived.by(() => {
		switch (runStatusPhase) {
			case 'running':
				return m.run_status_running({ count: runningRequestedCount });
			case 'initializing':
				return m.run_status_initializing();
			case 'progress':
				return m.run_status_progress({
					count: runningRequestedCount,
					percent: Math.round(runningProgress * 100)
				});
			case 'almost-done':
				return m.run_status_almost_done();
			case 'completed':
				return m.run_status_completed({ count: fmtNum(lastSimulatedCount) });
			default:
				return '';
		}
	});
	let resultStage: string = $state('none');
	let lastSimulatedFingerprint = $state('');
	let lastSimulatedCount = $state(0);
	let lastSimulatedSeed: number | null = $state<number | null>(null);

	let selectedCurrencyCode: CurrencyCode = $state('EUR');
	const DEFAULT_EQUITY_BOND_CORRELATION = -0.1;
	const DEFAULT_ANNUAL_FEE_PERCENT = 0.005;
	const DEFAULT_TAX_ON_GAINS_PERCENT = 0.15;
	const DEFAULT_SKEWNESS = 0;
	const DEFAULT_KURTOSIS = 3;
	const FULL_MONTE_CARLO_MIN_SIMULATIONS = 20000;
	const DEFAULT_FULL_MONTE_CARLO_SIMULATIONS = 60000;
	let stockBoundaryPercent = $state(DEFAULT_STOCK_BOUNDARY_PERCENT);
	let bondBoundaryPercent = $state(DEFAULT_BOND_BOUNDARY_PERCENT);
	const initialParametricMetrics: InvestmentMetricInputs = {
		stockMean: ASSUMPTION_REFERENCES.EUR.stockMetric.mean,
		stockStd: ASSUMPTION_REFERENCES.EUR.stockMetric.std,
		stockSkew: DEFAULT_SKEWNESS,
		stockKurt: DEFAULT_KURTOSIS,
		bondMean: ASSUMPTION_REFERENCES.EUR.bondMetric.mean,
		bondStd: ASSUMPTION_REFERENCES.EUR.bondMetric.std,
		bondSkew: DEFAULT_SKEWNESS,
		bondKurt: DEFAULT_KURTOSIS,
		bankMean: ASSUMPTION_REFERENCES.EUR.bankMetric.mean,
		bankStd: ASSUMPTION_REFERENCES.EUR.bankMetric.std,
		bankSkew: DEFAULT_SKEWNESS,
		bankKurt: DEFAULT_KURTOSIS
	};
	let parametricMetrics: InvestmentMetricInputs = $state({ ...initialParametricMetrics });
	let lastAppliedReferenceCurrency = '';
	let historicalMarketData: HistoricalMarketDataset | null = $state<HistoricalMarketDataset | null>(
		null
	);
	let historicalDataLoadFailed = $state(false);
	const historicalDataLoadError = $derived(
		historicalDataLoadFailed ? m.historical_data_load_error() : ''
	);
	let showHistoricalMethodologyInfo = $state(false);

	// ─── Core inputs ─────────────────────────────────────────────────────────────

	let input: PlannerInput = $state({
		simulationMode: 'historical',
		historicalMomentTargeting: false,
		currentAge: 35,
		retirementAge: 62,
		simulateUntilAge: 90,
		currentSavings: 120000,
		meanReturn: calcBlendPortfolioMetrics(
			initialParametricMetrics,
			DEFAULT_ALLOCATION,
			DEFAULT_EQUITY_BOND_CORRELATION
		).mean,
		returnVariability: calcBlendPortfolioMetrics(
			initialParametricMetrics,
			DEFAULT_ALLOCATION,
			DEFAULT_EQUITY_BOND_CORRELATION
		).std,
		returnSkewness: calcBlendPortfolioMetrics(
			initialParametricMetrics,
			DEFAULT_ALLOCATION,
			DEFAULT_EQUITY_BOND_CORRELATION
		).skewness,
		returnKurtosis: calcBlendPortfolioMetrics(
			initialParametricMetrics,
			DEFAULT_ALLOCATION,
			DEFAULT_EQUITY_BOND_CORRELATION
		).kurtosis,
		equityBondCorrelation: DEFAULT_EQUITY_BOND_CORRELATION,
		inflationMean: ASSUMPTION_REFERENCES.EUR.inflationMetric.mean,
		inflationVariability: ASSUMPTION_REFERENCES.EUR.inflationMetric.std,
		inflationSkewness: DEFAULT_SKEWNESS,
		inflationKurtosis: DEFAULT_KURTOSIS,
		annualFeePercent: DEFAULT_ANNUAL_FEE_PERCENT,
		taxOnGainsPercent: DEFAULT_TAX_ON_GAINS_PERCENT,
		blockLength: 6,
		inflationCrisisSpread: 0.015,
		safeWithdrawalRate: 0.04,
		withdrawalStrategy: { ...DEFAULT_WITHDRAWAL_STRATEGY },
		simulations: DEFAULT_FULL_MONTE_CARLO_SIMULATIONS,
		regimeModel: calcBuildRegimeModelFromPortfolio(
			calcBlendPortfolioMetrics(
				initialParametricMetrics,
				DEFAULT_ALLOCATION,
				DEFAULT_EQUITY_BOND_CORRELATION
			).mean,
			calcBlendPortfolioMetrics(
				initialParametricMetrics,
				DEFAULT_ALLOCATION,
				DEFAULT_EQUITY_BOND_CORRELATION
			).std,
			calcBlendPortfolioMetrics(
				initialParametricMetrics,
				DEFAULT_ALLOCATION,
				DEFAULT_EQUITY_BOND_CORRELATION
			).skewness,
			calcBlendPortfolioMetrics(
				initialParametricMetrics,
				DEFAULT_ALLOCATION,
				DEFAULT_EQUITY_BOND_CORRELATION
			).kurtosis,
			ASSUMPTION_REFERENCES.EUR.regimeTemplate
		),
		historicalAnnualReturns: undefined
	});

	const selectedCurrency = $derived(
		CURRENCIES.find((c) => c.code === selectedCurrencyCode) ?? CURRENCIES[0]
	);
	const selectedAssumptionReference = $derived(ASSUMPTION_REFERENCES[selectedCurrencyCode]);
	const selectedHistoricalRegion = $derived(
		historicalMarketData?.regions?.[selectedCurrencyCode] ?? null
	);

	const historicalMetrics = $derived(
		calcGetHistoricalInvestmentMetrics(historicalMarketData, selectedCurrencyCode)
	);
	const activeMetrics = $derived(
		input.simulationMode === 'historical' && historicalMetrics && !input.historicalMomentTargeting
			? historicalMetrics
			: parametricMetrics
	);

	let parametricInflationMean = $state(ASSUMPTION_REFERENCES.EUR.inflationMetric.mean);
	let parametricInflationVariability = $state(ASSUMPTION_REFERENCES.EUR.inflationMetric.std);
	let parametricInflationSkewness = $state(DEFAULT_SKEWNESS);
	let parametricInflationKurtosis = $state(DEFAULT_KURTOSIS);

	/**
	 * Historical mode samples inflation from the same months as returns, so the inflation it
	 * displays and hands to the engine is summarized from that series. Other modes model
	 * inflation from the editable assumptions.
	 */
	const activeInflation = $derived.by(() => {
		if (input.simulationMode === 'historical' && !input.historicalMomentTargeting) {
			const annualInflation = calcBuildHistoricalAnnualInflation(
				historicalMarketData,
				selectedCurrencyCode
			);
			if (annualInflation.length >= 10) return calcSummarizeSeriesDistribution(annualInflation);
			const reference = ASSUMPTION_REFERENCES[selectedCurrencyCode].inflationMetric;
			return {
				mean: reference.mean,
				std: reference.std,
				skewness: DEFAULT_SKEWNESS,
				kurtosis: DEFAULT_KURTOSIS
			};
		}
		return {
			mean: parametricInflationMean,
			std: parametricInflationVariability,
			skewness: parametricInflationSkewness,
			kurtosis: parametricInflationKurtosis
		};
	});

	function fmtNum(n: number, decimals = 0): string {
		if (n == null || isNaN(n)) return '0';
		const fixed = Math.abs(n).toFixed(decimals);
		const [intPart, decPart] = fixed.split('.');
		const withSep = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, "'");
		const sign = n < 0 ? '-' : '';
		return decimals > 0 && decPart ? `${sign}${withSep}.${decPart}` : `${sign}${withSep}`;
	}

	function fmtCompactValue(value: number): string {
		const abs = Math.abs(value);
		if (abs >= 1_000_000) {
			const millions = abs / 1_000_000;
			const shown =
				millions >= 10 ? Math.round(millions).toString() : millions.toFixed(1).replace(/\.0$/, '');
			return `${value < 0 ? '-' : ''}${shown} mln`;
		}
		if (abs >= 1_000) {
			const thousands = abs / 1_000;
			const shown =
				thousands >= 10
					? Math.round(thousands).toString()
					: thousands.toFixed(1).replace(/\.0$/, '');
			return `${value < 0 ? '-' : ''}${shown}k`;
		}
		return Math.round(value).toString();
	}

	const fmtCompactCurrency = $derived(
		(n: number) => `${selectedCurrency.symbol}\u00A0${fmtCompactValue(n)}`
	);

	function toSignificant(value: number, digits = 3): number {
		if (!Number.isFinite(value) || value === 0) return 0;
		return Number(value.toPrecision(digits));
	}

	function stripTrailingZeros(value: string): string {
		return value.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
	}

	function fmtHoverCompactValue(value: number): string {
		return fmtCompactValue(value);
	}

	const fmtHoverCompactCurrency = $derived(
		(n: number) => `${selectedCurrency.symbol}\u00A0${fmtHoverCompactValue(n)}`
	);

	/** Money and counts, where `120.000` means 120 thousand. */
	function numFromEvent(e: Event, fallback: number, parse = parseLocalizedNumber): number {
		const element = e.target as HTMLInputElement;
		const value = parse(element.value);
		if (value !== null) {
			element.setCustomValidity('');
			return value;
		}
		element.setCustomValidity('Enter a valid number.');
		element.reportValidity();
		return fallback;
	}

	/** Ages and distribution parameters, which are never entered in thousands. */
	function decimalFromEvent(e: Event, fallback: number): number {
		return numFromEvent(e, fallback, parseLocalizedDecimal);
	}

	function decimalFromPercentEvent(e: Event, fallback: number): number {
		return numFromEvent(e, fallback * 100, parseLocalizedPercent) / 100;
	}

	function fmtPercentInput(decimal: number, decimals = 2): string {
		const pct = decimal * 100;
		return pct
			.toFixed(decimals)
			.replace(/\.00$/, '')
			.replace(/(\.\d)0$/, '$1');
	}

	function fmtPercentDisplay(decimal: number, decimals = 2): string {
		return `${fmtPercentInput(decimal, decimals)}%`;
	}

	function fmtPercentInputSig3(decimal: number): string {
		const percent = toSignificant(decimal * 100, 3);
		return stripTrailingZeros(percent.toString());
	}

	const percentFormatter = new Intl.NumberFormat('en-US', {
		style: 'percent',
		maximumFractionDigits: 1
	});

	function applyInvestmentAllocationMetrics() {
		const allocation = calcGetAllocationSplit(stockBoundaryPercent, bondBoundaryPercent);
		const blended = calcBlendPortfolioMetrics(
			activeMetrics,
			allocation,
			input.equityBondCorrelation,
			DEFAULT_SKEWNESS,
			DEFAULT_KURTOSIS
		);
		const historicalAnnualReturns = calcBuildPortfolioHistoricalReturns(
			historicalMarketData,
			selectedCurrencyCode,
			allocation
		);
		const monthlySeries = calcBuildPortfolioHistoricalMonthlySeries(
			historicalMarketData,
			selectedCurrencyCode,
			allocation
		);
		const historicalMonthlyReturns = monthlySeries.returns;
		// Single source of truth for effective moments (see TODO 0.10): when the
		// simulation actually bootstraps the realized historical series (historical
		// mode, no moment targeting), display/target the realized series' own moments;
		// otherwise use the parametric blend. Must stay in sync with
		// applyReferenceDefaults.
		const useHistoricalMoments =
			input.simulationMode === 'historical' &&
			!input.historicalMomentTargeting &&
			historicalAnnualReturns.length >= 10;
		const dataMoments = useHistoricalMoments
			? calcSummarizeSeriesDistribution(historicalAnnualReturns)
			: null;
		const effectiveMean = dataMoments ? dataMoments.mean : blended.mean;
		const effectiveStd = dataMoments ? dataMoments.std : blended.std;
		const effectiveSkew = dataMoments ? dataMoments.skewness : blended.skewness;
		const effectiveKurt = dataMoments ? dataMoments.kurtosis : blended.kurtosis;
		const regimeModel = calcBuildRegimeModelFromPortfolio(
			effectiveMean,
			effectiveStd,
			effectiveSkew,
			effectiveKurt,
			selectedAssumptionReference.regimeTemplate
		);
		input = {
			...input,
			meanReturn: effectiveMean,
			returnVariability: effectiveStd,
			returnSkewness: effectiveSkew,
			returnKurtosis: effectiveKurt,
			regimeModel,
			equityBondCorrelation: input.equityBondCorrelation,
			inflationMean: activeInflation.mean,
			inflationVariability: activeInflation.std,
			inflationSkewness: activeInflation.skewness,
			inflationKurtosis: activeInflation.kurtosis,
			historicalAnnualReturns:
				historicalAnnualReturns.length >= 10 ? historicalAnnualReturns : undefined,
			historicalMonthlyReturns:
				historicalMonthlyReturns.length >= 120 ? historicalMonthlyReturns : undefined,
			historicalMonthlyInflation: jointInflationSeries(
				historicalMonthlyReturns,
				monthlySeries.inflation
			)
		};
	}

	/**
	 * Joint (return, inflation) bootstrapping is only appropriate when the simulation
	 * actually samples the realized historical series and the user is not overriding
	 * inflation assumptions — otherwise their explicit inflation inputs would be ignored.
	 */
	function jointInflationSeries(returns: number[], inflation: number[]): number[] | undefined {
		const eligible =
			input.simulationMode === 'historical' &&
			!input.historicalMomentTargeting &&
			returns.length >= 120 &&
			inflation.length === returns.length;
		return eligible ? inflation : undefined;
	}

	function normalizeAllocationBoundaries() {
		const roundedStockBoundary = clamp(Math.round(stockBoundaryPercent), 0, 100);
		const roundedBondBoundary = clamp(Math.round(bondBoundaryPercent), 0, 100);
		const leftBoundary = Math.min(roundedStockBoundary, roundedBondBoundary);
		const rightBoundary = Math.max(roundedStockBoundary, roundedBondBoundary);

		if (stockBoundaryPercent !== leftBoundary) stockBoundaryPercent = leftBoundary;
		if (bondBoundaryPercent !== rightBoundary) bondBoundaryPercent = rightBoundary;
	}

	function onStockBoundaryChange() {
		normalizeAllocationBoundaries();
		applyInvestmentAllocationMetrics();
	}

	function onBondBoundaryChange() {
		normalizeAllocationBoundaries();
		applyInvestmentAllocationMetrics();
	}

	$effect(() => {
		normalizeAllocationBoundaries();
	});

	const stockAllocationPercent = $derived(clamp(stockBoundaryPercent, 0, 100));
	const bondAllocationPercent = $derived(clamp(bondBoundaryPercent - stockBoundaryPercent, 0, 100));
	const bankAllocationPercent = $derived(clamp(100 - bondBoundaryPercent, 0, 100));

	// ─── Moved Core inputs higher up to fix initialization refs ──────────────────

	async function onInvestmentMetricChange() {
		parametricMetrics = {
			...parametricMetrics,
			stockStd: Math.max(0, parametricMetrics.stockStd),
			stockKurt: Math.max(1, parametricMetrics.stockKurt),
			bondStd: Math.max(0, parametricMetrics.bondStd),
			bondKurt: Math.max(1, parametricMetrics.bondKurt),
			bankStd: Math.max(0, parametricMetrics.bankStd),
			bankKurt: Math.max(1, parametricMetrics.bankKurt)
		};
		await tick();
		applyInvestmentAllocationMetrics();
	}

	async function onInflationMetricChange() {
		// The upper bound is generous — the highest annual CPI standard deviation in the
		// reference series is under 5pp — but it stops the field holding a number that makes
		// the engine's inflation clamp the only thing standing between the user and a
		// meaningless run. The clamp is still the load-bearing guard; this keeps the input
		// itself honest and the displayed variance drag finite.
		parametricInflationVariability = Math.min(0.5, Math.max(0, parametricInflationVariability));
		parametricInflationKurtosis = Math.max(1, parametricInflationKurtosis);
		await tick();
		applyInvestmentAllocationMetrics();
	}

	async function onSimulationSettingsChange() {
		// Await Svelte 4 logic so that `$:` reactive derivations
		// for activeMetrics fully resolve before flushing input properties to monte carlo engine
		await tick();
		applyInvestmentAllocationMetrics();
	}

	function applyReferenceDefaults(currencyCode: CurrencyCode) {
		const reference = ASSUMPTION_REFERENCES[currencyCode];
		parametricMetrics = {
			stockMean: reference.stockMetric.mean,
			stockStd: reference.stockMetric.std,
			stockSkew: DEFAULT_SKEWNESS,
			stockKurt: DEFAULT_KURTOSIS,
			bondMean: reference.bondMetric.mean,
			bondStd: reference.bondMetric.std,
			bondSkew: DEFAULT_SKEWNESS,
			bondKurt: DEFAULT_KURTOSIS,
			bankMean: reference.bankMetric.mean,
			bankStd: reference.bankMetric.std,
			bankSkew: DEFAULT_SKEWNESS,
			bankKurt: DEFAULT_KURTOSIS
		};
		parametricInflationMean = reference.inflationMetric.mean;
		parametricInflationVariability = reference.inflationMetric.std;
		parametricInflationSkewness = DEFAULT_SKEWNESS;
		parametricInflationKurtosis = DEFAULT_KURTOSIS;

		// Force re-evaluating active metrics, then calculate everything based on it.
		// However, activeMetrics evaluates reactively, so we compute manually here just to push initial values.
		const historicalMetricsLocal = calcGetHistoricalInvestmentMetrics(
			historicalMarketData,
			currencyCode
		);
		const tempActiveMetrics =
			input.simulationMode === 'historical' &&
			historicalMetricsLocal &&
			!input.historicalMomentTargeting
				? historicalMetricsLocal
				: parametricMetrics;

		const allocation = calcGetAllocationSplit(stockBoundaryPercent, bondBoundaryPercent);
		const estimatedCorrelation = calcEstimateEquityBondCorrelation(
			historicalMarketData,
			currencyCode
		);
		const effectiveCorrelation = clamp(
			estimatedCorrelation ?? DEFAULT_EQUITY_BOND_CORRELATION,
			-1,
			1
		);
		const blended = calcBlendPortfolioMetrics(
			tempActiveMetrics,
			allocation,
			effectiveCorrelation,
			DEFAULT_SKEWNESS,
			DEFAULT_KURTOSIS
		);
		const historicalAnnualReturns = calcBuildPortfolioHistoricalReturns(
			historicalMarketData,
			currencyCode,
			allocation
		);
		const monthlySeries = calcBuildPortfolioHistoricalMonthlySeries(
			historicalMarketData,
			currencyCode,
			allocation
		);
		const historicalMonthlyReturns = monthlySeries.returns;
		// Same effective-moments rule as applyInvestmentAllocationMetrics (TODO 0.10):
		// realized-series moments only when the simulation actually bootstraps them.
		const useHistoricalMoments =
			input.simulationMode === 'historical' &&
			!input.historicalMomentTargeting &&
			historicalAnnualReturns.length >= 10;
		const dataMoments = calcSummarizeSeriesDistribution(historicalAnnualReturns);
		const effectiveMean = useHistoricalMoments ? dataMoments.mean : blended.mean;
		const effectiveStd = useHistoricalMoments ? dataMoments.std : blended.std;
		const effectiveSkew = useHistoricalMoments ? dataMoments.skewness : blended.skewness;
		const effectiveKurt = useHistoricalMoments ? dataMoments.kurtosis : blended.kurtosis;
		const regimeModel = calcBuildRegimeModelFromPortfolio(
			effectiveMean,
			effectiveStd,
			effectiveSkew,
			effectiveKurt,
			reference.regimeTemplate
		);
		input = {
			...input,
			meanReturn: effectiveMean,
			returnVariability: effectiveStd,
			returnSkewness: effectiveSkew,
			returnKurtosis: effectiveKurt,
			equityBondCorrelation: effectiveCorrelation,
			inflationMean: activeInflation.mean,
			inflationVariability: activeInflation.std,
			inflationSkewness: activeInflation.skewness,
			inflationKurtosis: activeInflation.kurtosis,
			regimeModel,
			historicalAnnualReturns:
				historicalAnnualReturns.length >= 10 ? historicalAnnualReturns : undefined,
			historicalMonthlyReturns:
				historicalMonthlyReturns.length >= 120 ? historicalMonthlyReturns : undefined,
			historicalMonthlyInflation: jointInflationSeries(
				historicalMonthlyReturns,
				monthlySeries.inflation
			)
		};
	}

	const currentConditions = $derived(
		calcBuildCurrentConditionsMetrics(historicalMarketData, selectedCurrencyCode)
	);

	/**
	 * Switches the return assumptions to the latest yields embedded in the dataset (see
	 * `buildCurrentConditionsMetrics`). Runs in Historical-with-Adjustments mode so the
	 * bootstrap keeps real historical sequencing and volatility while its means are
	 * shifted to the forward-looking targets. Inflation is left at the regional
	 * assumption and stays user-editable.
	 */
	function applyCurrentConditions() {
		if (!currentConditions) return;
		parametricMetrics = { ...parametricMetrics, ...currentConditions.metrics };
		input.simulationMode = 'historical';
		input.historicalMomentTargeting = true;
		onSimulationSettingsChange();
	}

	function resetStockMetricsToDefault() {
		const reference = selectedAssumptionReference.stockMetric;
		const historicalMetric = selectedHistoricalRegion?.assetMoments.equity;
		parametricMetrics = {
			...parametricMetrics,
			stockMean: reference.mean,
			stockStd: reference.std,
			stockSkew: historicalMetric?.skewness ?? DEFAULT_SKEWNESS,
			stockKurt: historicalMetric?.kurtosis ?? DEFAULT_KURTOSIS
		};
		onInvestmentMetricChange();
	}

	function resetBondMetricsToDefault() {
		const reference = selectedAssumptionReference.bondMetric;
		const historicalMetric = selectedHistoricalRegion?.assetMoments.bond;
		parametricMetrics = {
			...parametricMetrics,
			bondMean: reference.mean,
			bondStd: reference.std,
			bondSkew: historicalMetric?.skewness ?? DEFAULT_SKEWNESS,
			bondKurt: historicalMetric?.kurtosis ?? DEFAULT_KURTOSIS
		};
		onInvestmentMetricChange();
	}

	function resetBankMetricsToDefault() {
		const reference = selectedAssumptionReference.bankMetric;
		const historicalMetric = selectedHistoricalRegion?.assetMoments.cash;
		parametricMetrics = {
			...parametricMetrics,
			bankMean: reference.mean,
			bankStd: reference.std,
			bankSkew: historicalMetric?.skewness ?? DEFAULT_SKEWNESS,
			bankKurt: historicalMetric?.kurtosis ?? DEFAULT_KURTOSIS
		};
		onInvestmentMetricChange();
	}

	function resetInflationToDefault() {
		const reference = selectedAssumptionReference.inflationMetric;
		parametricInflationMean = reference.mean;
		parametricInflationVariability = reference.std;
		parametricInflationSkewness = DEFAULT_SKEWNESS;
		parametricInflationKurtosis = DEFAULT_KURTOSIS;
		input = {
			...input,
			inflationMean: activeInflation.mean,
			inflationVariability: activeInflation.std,
			inflationSkewness: activeInflation.skewness,
			inflationKurtosis: activeInflation.kurtosis
		};
	}

	function resetDragToDefault() {
		input = {
			...input,
			annualFeePercent: DEFAULT_ANNUAL_FEE_PERCENT,
			taxOnGainsPercent: DEFAULT_TAX_ON_GAINS_PERCENT
		};
	}

	$effect(() => {
		if (selectedCurrencyCode !== lastAppliedReferenceCurrency) {
			applyReferenceDefaults(selectedCurrencyCode);
			lastAppliedReferenceCurrency = selectedCurrencyCode;
		}
	});

	// ─── Variable spending periods ────────────────────────────────────────────────

	let spendingPeriods: SpendingPeriod[] = $state([
		{
			id: 'sp-default',
			label: m.row_default_living_expenses(),
			fromAge: 35,
			toAge: 90,
			yearlyAmount: 32000,
			inflationAdjusted: true
		}
	]);

	function addSpendingPeriod() {
		spendingPeriods = [
			...spendingPeriods,
			{
				id: `sp-${Date.now()}`,
				label: m.row_default_extra_spending(),
				fromAge: input.currentAge,
				toAge: input.currentAge + 5,
				yearlyAmount: 5000,
				inflationAdjusted: true
			}
		];
	}

	function removeSpendingPeriod(id: string) {
		if (id === 'sp-default') return;
		spendingPeriods = spendingPeriods.filter((p) => p.id !== id);
	}

	$effect(() => {
		const living = spendingPeriods.find((period) => period.id === 'sp-default');
		let changed = false;

		if (living) {
			if (living.fromAge !== input.currentAge) {
				living.fromAge = input.currentAge;
				changed = true;
			}
			if (living.toAge !== input.simulateUntilAge) {
				living.toAge = input.simulateUntilAge;
				changed = true;
			}
		}

		if (changed) {
			spendingPeriods = [...spendingPeriods];
		}
	});

	// ─── Income sources ───────────────────────────────────────────────────────────

	let incomeSources: IncomeSource[] = $state([
		{
			id: 'is-default',
			label: m.row_default_salary(),
			fromAge: 35,
			toAge: 50,
			yearlyAmount: 65000,
			inflationAdjusted: true
		},
		{
			id: 'is-pension',
			label: m.row_default_pension(),
			fromAge: 67,
			toAge: 90,
			yearlyAmount: 15000,
			inflationAdjusted: true
		}
	]);

	function addIncomeSource() {
		const pensionStartAge =
			incomeSources.find((source) => source.id === 'is-pension')?.fromAge ?? 67;
		incomeSources = [
			...incomeSources,
			{
				id: `is-${Date.now()}`,
				...additionalIncomeDefaults(input.retirementAge, pensionStartAge, input.simulateUntilAge)
			}
		];
	}

	function removeIncomeSource(id: string) {
		if (id === 'is-default' || id === 'is-pension') return;
		incomeSources = incomeSources.filter((s) => s.id !== id);
	}

	$effect(() => {
		const salary = incomeSources.find((src) => src.id === 'is-default');
		const pension = incomeSources.find((src) => src.id === 'is-pension');
		let changed = false;

		if (salary) {
			if (salary.fromAge !== input.currentAge) {
				salary.fromAge = input.currentAge;
				changed = true;
			}
			if (salary.toAge !== input.retirementAge) {
				salary.toAge = input.retirementAge;
				changed = true;
			}
		}

		if (pension && pension.toAge !== input.simulateUntilAge) {
			pension.toAge = input.simulateUntilAge;
			changed = true;
		}

		if (changed) {
			incomeSources = [...incomeSources];
		}
	});

	// ─── Already retired ──────────────────────────────────────────────────────────
	//
	// Drawdown-only mode, encoded as `retirementAge === currentAge` rather than as its own
	// field so that share links, the worker payload and both engines carry it for free.
	// See `isAlreadyRetired` in retirementEngine.ts for what the engines do differently.

	const alreadyRetired = $derived(isAlreadyRetired(input));

	// Remembered so unticking restores the age the user had rather than a default. Seeded
	// from the initial input, which is why a share link that arrives already retired falls
	// back to `currentAge + 1` below.
	let rememberedRetirementAge = $state(62);

	function setAlreadyRetired(next: boolean) {
		if (next) {
			if (!alreadyRetired) rememberedRetirementAge = input.retirementAge;
			input.retirementAge = input.currentAge;
		} else {
			input.retirementAge = Math.max(rememberedRetirementAge, input.currentAge + 1);
		}
		onSimulationSettingsChange();
	}

	// Current age is still editable while retired, so keep retirement pinned to it —
	// otherwise nudging the age silently drops the user back into accumulation.
	$effect(() => {
		if (alreadyRetired && input.retirementAge !== input.currentAge) {
			input.retirementAge = input.currentAge;
		}
	});

	// What the engines actually receive. The salary row spans current age → retirement age,
	// an empty interval once those coincide; dropping it avoids paying a single month of
	// salary at month 0 (`incomeAtAge` is inclusive at both ends). The UI keeps the row in
	// `incomeSources` so its amount survives unticking the box.
	const effectiveIncomeSources = $derived(
		alreadyRetired ? incomeSources.filter((src) => src.id !== 'is-default') : incomeSources
	);

	// ─── Lump-sum events ──────────────────────────────────────────────────────────

	let lumpSumEvents: LumpSumEvent[] = $state([]);

	function addLumpSumEvent() {
		lumpSumEvents = [
			...lumpSumEvents,
			{
				id: `ls-${Date.now()}`,
				label: m.row_default_one_time_event(),
				age: input.retirementAge,
				amount: -10000 // default: expense
			}
		];
	}

	function removeLumpSumEvent(id: string) {
		lumpSumEvents = lumpSumEvents.filter((e) => e.id !== id);
	}

	/**
	 * Validation errors are recalculated rather than stored as translated text, so changing
	 * language updates an error that is already visible. Unexpected worker errors retain their
	 * detail in the language of that run; after a locale change a localized generic message is
	 * safer than mixing languages or pretending the detail itself can be translated.
	 */
	const errorMessage = $derived.by(() => {
		if (validationErrorVisible) {
			return (
				validateSimulationInputs(input, spendingPeriods, effectiveIncomeSources, lumpSumEvents)
					.error ?? ''
			);
		}
		if (!runtimeErrorMessage) return '';
		return runtimeErrorLocale === currentLocale()
			? runtimeErrorMessage
			: m.calculation_failed_generic();
	});

	// ─── Derived ──────────────────────────────────────────────────────────────────

	const FI_TARGET_SUCCESS_PROBABILITY = 0.95;

	const annualFeeRate = $derived(clamp(input.annualFeePercent, 0, 1));
	const taxOnGainsRate = $derived(clamp(input.taxOnGainsPercent, 0, 1));
	const nominalReturnAfterCostsEstimate = $derived(
		input.meanReturn > 0
			? input.meanReturn * (1 - taxOnGainsRate) - annualFeeRate
			: input.meanReturn
	);
	const nominalStdAfterCostsEstimate = $derived(
		input.returnVariability * (1 - taxOnGainsRate) * (1 - annualFeeRate)
	);
	const portfolioDisplaySkew = $derived(input.returnSkewness);
	const portfolioDisplayKurt = $derived(input.returnKurtosis);
	const realReturnShapeEstimate = $derived(
		calcEstimateRealReturnShape(
			{
				std: nominalStdAfterCostsEstimate,
				skewness: input.returnSkewness,
				kurtosis: input.returnKurtosis
			},
			{
				std: input.inflationVariability,
				skewness: input.inflationSkewness,
				kurtosis: input.inflationKurtosis
			}
		)
	);
	const realReturnEstimate = $derived(
		(1 + nominalReturnAfterCostsEstimate) / (1 + input.inflationMean) - 1
	);
	const realReturnStdEstimate = $derived(
		Math.sqrt(nominalStdAfterCostsEstimate ** 2 + input.inflationVariability ** 2)
	);
	const realReturn68Low = $derived(realReturnEstimate - realReturnStdEstimate);
	const realReturn68High = $derived(realReturnEstimate + realReturnStdEstimate);
	const realReturn95Low = $derived(realReturnEstimate - 2 * realReturnStdEstimate);
	const realReturn95High = $derived(realReturnEstimate + 2 * realReturnStdEstimate);
	const realReturnPercentiles = $derived(
		[
			{ label: 'P5', probability: 0.05, z: -1.6448536269514722 },
			{ label: 'P10', probability: 0.1, z: -1.2815515655446004 },
			{ label: 'P25', probability: 0.25, z: -0.6744897501960817 },
			{ label: 'P50', probability: 0.5, z: 0 },
			{ label: 'P75', probability: 0.75, z: 0.6744897501960817 },
			{ label: 'P90', probability: 0.9, z: 1.2815515655446004 },
			{ label: 'P95', probability: 0.95, z: 1.6448536269514722 }
		].map((entry) => ({
			label: entry.label,
			probability: entry.probability,
			value: realReturnEstimate + entry.z * realReturnStdEstimate
		}))
	);
	const realReturnCdfMin = $derived(
		Math.min(realReturn95Low, ...realReturnPercentiles.map((point) => point.value))
	);
	const realReturnCdfMax = $derived(
		Math.max(realReturn95High, ...realReturnPercentiles.map((point) => point.value))
	);
	const realReturnCdfSpan = $derived(Math.max(1e-6, realReturnCdfMax - realReturnCdfMin));
	const zeroReturnPercentile = $derived(
		(() => {
			if (realReturnStdEstimate <= 1e-9) {
				if (realReturnEstimate < 0) return 1;
				if (realReturnEstimate > 0) return 0;
				return 0.5;
			}
			const z = (0 - realReturnEstimate) / realReturnStdEstimate;
			return clamp(calcNormalCdf(z), 0, 1);
		})()
	);
	const realReturnCdfXTicks = $derived(
		(() => {
			// Generate base percentile ticks
			const basePercentiles = [...realReturnPercentiles]
				.filter((p) => p.label !== 'P50')
				.map((p) => ({
					value: p.value,
					labels: [p.label],
					color: p.value > 0 ? '#16a34a' : p.value < 0 ? '#dc2626' : '#475569'
				}));

			// Inject the calculated Geometric CAGR as a special tick
			const geometricCagr =
				realReturnEstimate - (realReturnStdEstimate * realReturnStdEstimate) / 2;
			const allPoints = [...basePercentiles];

			// Only inject CAGR tick if there is actual variance to drag it away from the Arithmetic Mean
			if (realReturnStdEstimate > 1e-9) {
				allPoints.push({
					value: geometricCagr,
					labels: ['CAGR'],
					color: geometricCagr > 0 ? '#16a34a' : geometricCagr < 0 ? '#dc2626' : '#475569'
				});
			}

			allPoints.sort((a, b) => a.value - b.value);
			const merged: { value: number; labels: string[]; color: string }[] = [];

			for (const point of allPoints) {
				const existing = merged.find((entry) => Math.abs(entry.value - point.value) < 0.001);
				if (existing) {
					existing.labels.push(...point.labels);
				} else {
					merged.push({ value: point.value, labels: [...point.labels], color: point.color });
				}
			}

			// 0-tick is now moved to the top axis, so we don't inject it into the bottom merged array anymore.

			merged.sort((a, b) => a.value - b.value);

			// If 0 gets too close to an adjacent tick (e.g. less than 1.5% distance), visually stagger its label
			const minVisualDistancePct = 0.015;
			for (let i = 0; i < merged.length; i++) {
				const current = merged[i];
				const prev = i > 0 ? merged[i - 1] : null;
				const next = i < merged.length - 1 ? merged[i + 1] : null;

				const distToPrev = prev ? Math.abs(current.value - prev.value) : Infinity;
				const distToNext = next ? Math.abs(next.value - current.value) : Infinity;

				// Only stagger the exactly 0 tick if it's crowded
				if (
					Math.abs(current.value) < 0.001 &&
					(distToPrev < minVisualDistancePct || distToNext < minVisualDistancePct)
				) {
					current.labels = current.labels.map(
						(l) => `<span style="display:inline-block; transform:translateY(12px)">${l}</span>`
					);
				}
			}

			return merged.map((entry) => {
				const bottomLabel = entry.labels.join('/');
				return {
					value: entry.value,
					label: `${fmtSignedPercent(entry.value, 1)}<br>${bottomLabel}`,
					color: entry.color
				};
			});
		})()
	);

	const realReturnCdfXTicksTop = $derived(
		(() => {
			if (realReturnStdEstimate <= 1e-9) return [];
			// `kind` rather than matching on the label text: the mean and break-even ticks read
			// differently from the sigma ticks, and their labels are now translated, so they
			// can no longer identify themselves.
			const topPoints = [
				{ sig: '-2σ', kind: 'sigma', z: -2, p: 0.02275 },
				{ sig: '-1σ', kind: 'sigma', z: -1, p: 0.15865 },
				{ sig: m.cdf_tick_mean(), kind: 'mean', z: 0, p: 0.5 },
				{ sig: '+1σ', kind: 'sigma', z: 1, p: 0.84135 },
				{ sig: '+2σ', kind: 'sigma', z: 2, p: 0.97725 },
				{
					sig: '',
					kind: 'breakeven',
					z: (0 - realReturnEstimate) / realReturnStdEstimate,
					p: zeroReturnPercentile
				}
			];
			return topPoints.map((pt) => {
				const value = realReturnEstimate + pt.z * realReturnStdEstimate;

				let pLabel = `P${Math.round(pt.p * 100)}`;
				let valLabel = fmtSignedPercent(value, 1);
				const sigLabel = pt.sig;

				if (pt.kind === 'mean') {
					pLabel = m.cdf_tick_arithmetic();
				} else if (pt.kind === 'breakeven') {
					valLabel = '0%';
				}

				const color = value > 0 ? '#16a34a' : value < 0 ? '#dc2626' : '#475569';
				return {
					value,
					color,
					label: `${sigLabel}<br>${pLabel}<br>${valLabel}`
				};
			});
		})()
	);

	function fmtSignedPercent(decimal: number, digits = 1): string {
		const pct = decimal * 100;
		return `${pct >= 0 ? '+' : ''}${pct.toFixed(digits)}%`;
	}

	const retirementYearlySpending = $derived(spendingAtAge(input.retirementAge, spendingPeriods));
	const actionableRecommendations = $derived(
		stats
			? buildActionableRecommendations(
					stats,
					input.retirementAge,
					retirementYearlySpending,
					FI_TARGET_SUCCESS_PROBABILITY,
					effectiveIncomeSources,
					lastSimulatedCount
				)
			: null
	);
	// Pre-run placeholder for the timeline chart only, so it has something to draw before the
	// first simulation. This is the old income-blind `spending / SWR`; once a run completes
	// the chart switches to the engine's income-aware `stats.fiTargetSWR`, which nets off
	// pensions and values each year at its own date. Do not read this as the FI target.
	const baselineFiTarget = $derived(
		retirementYearlySpending / Math.max(0.01, input.safeWithdrawalRate)
	);

	const previewTriggerKey = $derived(
		[
			selectedCurrencyCode,
			input.simulationMode,
			input.currentAge,
			input.retirementAge,
			input.simulateUntilAge,
			input.currentSavings,
			input.meanReturn,
			input.returnVariability,
			input.returnSkewness,
			input.returnKurtosis,
			input.equityBondCorrelation,
			input.regimeModel.stayGrowth,
			input.regimeModel.stayCrisis,
			input.regimeModel.growthMean,
			input.regimeModel.growthStd,
			input.regimeModel.crisisMean,
			input.regimeModel.crisisStd,
			input.historicalAnnualReturns?.length ?? 0,
			input.historicalMonthlyReturns?.length ?? 0,
			input.historicalMonthlyInflation?.length ?? 0,
			(input.historicalAnnualReturns ?? [])
				.slice(0, 5)
				.map((value) => value.toFixed(4))
				.join(','),
			(input.historicalAnnualReturns ?? [])
				.slice(-5)
				.map((value) => value.toFixed(4))
				.join(','),
			(input.historicalMonthlyReturns ?? [])
				.slice(0, 5)
				.map((value) => value.toFixed(5))
				.join(','),
			(input.historicalMonthlyReturns ?? [])
				.slice(-5)
				.map((value) => value.toFixed(5))
				.join(','),
			input.inflationMean,
			input.inflationVariability,
			input.inflationSkewness,
			input.inflationKurtosis,
			input.annualFeePercent,
			input.taxOnGainsPercent,
			input.safeWithdrawalRate,
			input.withdrawalStrategy?.kind ?? 'fixed',
			input.withdrawalStrategy?.guardrailBand ?? '',
			input.withdrawalStrategy?.adjustment ?? '',
			input.withdrawalStrategy?.withdrawalPercent ?? '',
			input.withdrawalStrategy?.spendingFloor ?? '',
			input.withdrawalStrategy?.spendingCeiling ?? '',
			stockBoundaryPercent,
			bondBoundaryPercent,
			activeMetrics.stockMean,
			activeMetrics.stockStd,
			activeMetrics.bondMean,
			activeMetrics.bondStd,
			activeMetrics.bankMean,
			activeMetrics.bankStd,
			spendingPeriods
				.map((p) => `${p.fromAge}:${p.toAge}:${p.yearlyAmount}:${p.inflationAdjusted ? 1 : 0}`)
				.join('|'),
			effectiveIncomeSources
				.map((s) => `${s.fromAge}:${s.toAge}:${s.yearlyAmount}:${s.inflationAdjusted ? 1 : 0}`)
				.join('|'),
			lumpSumEvents.map((e) => `${e.age}:${e.amount}`).join('|'),
			input.simulations,
			input.seed ?? ''
		].join('::')
	);

	let inputsChangedSinceLastRun = $derived(
		resultStage === 'final' && previewTriggerKey !== lastSimulatedFingerprint
	);

	$effect(() => {
		if (plotReady) {
			if (resultStage === 'none' && !running) {
				// Run automatically on first load with minimum simulations for speed
				void runSimulation(FULL_MONTE_CARLO_MIN_SIMULATIONS);
			}
		}
	});

	$effect(() => {
		// `drawRealReturnCdfChart` reads these outside this tracked scope, so the effect would
		// not re-run when they change unless it reads them itself. Collecting them into an
		// array is that read — the previous form was a column of bare expression statements,
		// which does the same thing but is indistinguishable from dead code to a reader or a
		// linter. Kept outside the readiness guard so a change still registers before the
		// chart element exists.
		const chartInputs = [
			// Locale included for the same reason as the rest: the chart's tick labels and
			// hover template are handed to Plotly imperatively, so a switch has to re-run
			// this effect to reach them.
			currentLocale(),
			realReturnPercentiles,
			realReturnCdfXTicks,
			realReturn68Low,
			realReturn68High,
			realReturn95Low,
			realReturn95High,
			realReturnCdfMin,
			realReturnCdfMax,
			realReturnCdfSpan
		];
		if (plotReady && realReturnCdfEl && chartInputs.length > 0) {
			scheduleRealReturnCdfChart();
		}
	});

	// Quick preview logic removed in favor of "Option 3: Stale Results Badge"
	// The user now sees previous results grayscaled until a full run completes.

	// ─── Lifecycle ────────────────────────────────────────────────────────────────

	// ─── URL-shareable scenarios (TODO 4.1) ──────────────────────────────────────
	// All user inputs + the seed serialize into a versioned `#s=` hash payload so a
	// shared link reproduces the exact displayed result. Derived fields (regime model,
	// effective moments, historical series) are rebuilt on restore, not serialized.

	function buildShareState() {
		const scalars: Record<string, number> = {};
		for (const key of SHARE_INPUT_SCALARS) {
			const value = (input as Record<string, unknown>)[key];
			if (typeof value === 'number' && Number.isFinite(value)) scalars[key] = value;
		}
		// Share the seed of the displayed run so the link reproduces it exactly.
		if (scalars.seed === undefined && lastSimulatedSeed !== null) {
			scalars.seed = lastSimulatedSeed;
		}
		return {
			v: 1,
			c: selectedCurrencyCode,
			l: currentLocale(),
			m: input.simulationMode,
			t: input.historicalMomentTargeting ? 1 : 0,
			ws: $state.snapshot(input.withdrawalStrategy) ?? { ...DEFAULT_WITHDRAWAL_STRATEGY },
			i: scalars,
			sb: stockBoundaryPercent,
			bb: bondBoundaryPercent,
			pm: $state.snapshot(parametricMetrics),
			pi: {
				mean: parametricInflationMean,
				std: parametricInflationVariability,
				skew: parametricInflationSkewness,
				kurt: parametricInflationKurtosis
			},
			sp: $state.snapshot(spendingPeriods),
			is: $state.snapshot(incomeSources),
			ls: $state.snapshot(lumpSumEvents)
		};
	}

	/**
	 * Seats a validated payload (see `parseShareState`) into component state. Order matters:
	 * the currency's reference defaults overwrite the same fields the payload restores, so
	 * they have to be loaded between the currency and the overlay.
	 */
	function applyShareState(state: unknown): boolean {
		const restored = parseShareState(state, (code) =>
			CURRENCIES.some((currency) => currency.code === code)
		);
		if (!restored) return false;

		if (restored.currencyCode) selectedCurrencyCode = restored.currencyCode as CurrencyCode;
		if (restored.simulationMode) input.simulationMode = restored.simulationMode;
		input.historicalMomentTargeting = restored.momentTargeting;
		if (restored.withdrawalStrategy) input.withdrawalStrategy = restored.withdrawalStrategy;

		// Load currency defaults + dataset series first, then overlay shared values.
		lastAppliedReferenceCurrency = selectedCurrencyCode;
		applyReferenceDefaults(selectedCurrencyCode);

		if (restored.stockBoundaryPercent !== null)
			stockBoundaryPercent = restored.stockBoundaryPercent;
		if (restored.bondBoundaryPercent !== null) bondBoundaryPercent = restored.bondBoundaryPercent;

		parametricMetrics = { ...parametricMetrics, ...restored.parametricMetrics };
		const pi = restored.parametricInflation;
		if (pi.mean !== undefined) parametricInflationMean = pi.mean;
		if (pi.std !== undefined) parametricInflationVariability = pi.std;
		if (pi.skew !== undefined) parametricInflationSkewness = pi.skew;
		if (pi.kurt !== undefined) parametricInflationKurtosis = pi.kurt;

		// Already clamped to the bounds the input handlers enforce at edit time: a link must
		// not be able to seat the app in a state the UI could not have produced.
		Object.assign(input, restored.scalars);

		// Seeded labels follow the language; anything the user typed is theirs and survives
		// verbatim. Without this a scenario would come back in the language it was created
		// in, which the language switch makes routine — it round-trips through this payload.
		if (restored.spendingPeriods)
			spendingPeriods = restored.spendingPeriods.map(withLocalizedLabel);
		if (restored.incomeSources) incomeSources = restored.incomeSources.map(withLocalizedLabel);
		if (restored.lumpSumEvents) lumpSumEvents = restored.lumpSumEvents.map(withLocalizedLabel);

		// Rebuild effective moments, regime model and historical series for the
		// restored currency/allocation/mode.
		applyInvestmentAllocationMetrics();
		return true;
	}

	/**
	 * Joined here rather than in the markup so the sentence boundary carries a real space:
	 * two adjacent mustaches around an `{#if}` render with nothing between them.
	 */
	const completedRunNote = $derived.by(() => {
		const shown = m.status_note_showing({ count: fmtNum(lastSimulatedCount) });
		if (lastSimulatedSeed === null) return shown;
		return `${shown} ${m.status_note_seed({ seed: lastSimulatedSeed })}`;
	});

	let shareLinkCopied = $state(false);

	async function copyShareLink() {
		const encoded = toBase64Url(JSON.stringify(buildShareState()));
		const url = `${window.location.origin}${window.location.pathname}#s=${encoded}`;
		history.replaceState(null, '', `#s=${encoded}`);
		try {
			await navigator.clipboard.writeText(url);
			shareLinkCopied = true;
			setTimeout(() => (shareLinkCopied = false), 2000);
		} catch {
			window.prompt(m.copy_link_prompt(), url);
		}
	}

	/**
	 * Changing language re-renders in place. `getLocale()` is backed by a rune (see
	 * `i18n.svelte.ts`), so every `m.*()` in the markup re-evaluates and nothing unmounts:
	 * the completed simulation, open disclosures and scroll position all survive. Charts
	 * redraw to translate their labels, so a zoomed chart returns to its default axes. This
	 * used to reload the page, which threw away results that cost seconds to
	 * compute for a change that costs milliseconds to apply.
	 */
	function switchLocale(locale: Locale) {
		applyLocale(locale);

		// Row labels are plain text by the time they are stored, so the rune cannot reach
		// them. Re-render the untouched ones; anything the user typed stays as written.
		spendingPeriods = spendingPeriods.map(withLocalizedLabel);
		incomeSources = incomeSources.map(withLocalizedLabel);
		lumpSumEvents = lumpSumEvents.map(withLocalizedLabel);

		// A share hash already in the address bar carries the language it was written with.
		// Left stale, it would restore the old one on the next reload, silently overriding
		// the choice just made. Absent, nothing is added — switching language is not an
		// event worth putting a payload in someone's URL for.
		if (decodeShareHash(window.location.hash)) {
			history.replaceState(null, '', `#s=${toBase64Url(JSON.stringify(buildShareState()))}`);
		}
	}

	function restoreFromShareHash() {
		const decoded = decodeShareHash(window.location.hash);
		if (decoded && !applyShareState(decoded)) {
			console.warn('Ignoring share-link payload this version cannot read');
		}
	}

	onMount(async () => {
		const module = await import('./plotly');
		Plotly = module.default ?? module;

		try {
			const response = await fetch(asset('assets/historical-market-data.json'), {
				cache: 'no-store'
			});
			if (response.ok) {
				const payload = await response.json();
				historicalMarketData = payload as HistoricalMarketDataset;
				lastAppliedReferenceCurrency = '';
				applyReferenceDefaults(selectedCurrencyCode);
			} else {
				historicalDataLoadFailed = true;
			}
		} catch {
			historicalDataLoadFailed = true;
		}

		restoreFromShareHash();

		plotReady = true;
	});

	onDestroy(() => {
		realReturnRenderDestroyed = true;
		realReturnRenderAgain = false;
		if (activeWorker) {
			activeWorker.terminate();
			activeWorker = null;
		}
		if (realReturnRenderFrame !== null) {
			cancelAnimationFrame(realReturnRenderFrame);
			realReturnRenderFrame = null;
		}
		if (Plotly && realReturnCdfEl) {
			Plotly.purge(realReturnCdfEl);
		}
	});

	// ─── Simulation ───────────────────────────────────────────────────────────────

	let activeWorker: Worker | null = null;
	let runningId: string | null = null;

	async function runSimulation(simCountOverride: number | undefined = undefined) {
		validationErrorVisible = false;
		runtimeErrorMessage = '';
		runtimeErrorLocale = null;
		const validated = validateSimulationInputs(
			input,
			spendingPeriods,
			effectiveIncomeSources,
			lumpSumEvents
		);
		if (validated.error) {
			validationErrorVisible = true;
			return;
		}

		let simCountToRun = simCountOverride !== undefined ? simCountOverride : input.simulations;

		const requestedSimulations = Math.max(
			FULL_MONTE_CARLO_MIN_SIMULATIONS,
			Math.round(simCountToRun)
		);

		// Capture the exact fingerprint of the inputs we are about to simulate
		const fingerprintForThisRun = previewTriggerKey;

		running = true;
		runningProgress = 0;
		runningRequestedCount = requestedSimulations;
		runStatusPhase = 'running';

		// Terminate any existing worker immediately
		if (activeWorker) {
			activeWorker.terminate();
		}

		activeWorker = createSimulationWorker();
		runningId = randomId();

		const seedForThisRun = input.seed ?? Math.floor(Math.random() * 1000000);
		const localeForThisRun = untrack(() => currentLocale());

		try {
			const workerResult = await new Promise<WorkerResultMessage['payload']>((resolve, reject) => {
				const payload: WorkerInputMessage['payload'] = $state.snapshot({
					input: {
						...input,
						simulations: requestedSimulations,
						seed: seedForThisRun
					},
					spendingPeriods,
					incomeSources: effectiveIncomeSources,
					lumpSumEvents,
					months: validated.months,
					retireMonth: validated.retireMonth,
					// Untracked deliberately. This payload is built synchronously, and one caller
					// of `runSimulation` is the auto-run effect — reading the locale rune in that
					// scope would make the effect depend on it, wiring a language switch to the
					// one thing this change exists to stop triggering.
					locale: localeForThisRun
				});

				const msg: WorkerInputMessage = {
					type: 'RUN_SIMULATION',
					id: runningId!,
					payload
				};

				activeWorker!.onmessage = (
					e: MessageEvent<WorkerResultMessage | WorkerErrorMessage | WorkerProgressMessage>
				) => {
					if (e.data.id === runningId) {
						if (e.data.type === 'SIMULATION_COMPLETE') {
							resolve(e.data.payload);
						} else if (e.data.type === 'SIMULATION_ERROR') {
							reject(new Error(e.data.payload.message));
						} else if (e.data.type === 'SIMULATION_PROGRESS') {
							runningProgress = e.data.payload.progress;
							if (runningProgress >= 0.9) {
								runStatusPhase = 'almost-done';
							} else if (runningProgress <= 0) {
								runStatusPhase = 'initializing';
							} else {
								runStatusPhase = 'progress';
							}
						}
					}
				};

				activeWorker!.onerror = (err) => {
					reject(
						new Error(m.worker_failed({ message: err.message }, { locale: localeForThisRun }))
					);
				};

				activeWorker!.postMessage(msg);
			});

			simulation = workerResult.simulation;
			stats = workerResult.stats;
			resultStage = 'final';
			lastSimulatedFingerprint = fingerprintForThisRun;
			lastSimulatedCount = workerResult.simCount;
			lastSimulatedSeed = seedForThisRun;
			runStatusPhase = 'completed';
		} catch (err: unknown) {
			runtimeErrorMessage = err instanceof Error ? err.message : String(err);
			runtimeErrorLocale = localeForThisRun;
			runStatusPhase = 'idle';
		} finally {
			running = false;
			if (activeWorker) {
				activeWorker.terminate();
				activeWorker = null;
			}
			await tick();
		}
	}

	function scheduleRealReturnCdfChart() {
		if (realReturnRenderDestroyed) return;
		if (realReturnRenderInFlight) {
			realReturnRenderAgain = true;
			return;
		}
		if (realReturnRenderFrame !== null) return;

		realReturnRenderFrame = requestAnimationFrame(() => {
			realReturnRenderFrame = null;
			void renderRealReturnCdfChart();
		});
	}

	async function renderRealReturnCdfChart() {
		if (!Plotly || !realReturnCdfEl) return;
		realReturnRenderInFlight = true;
		try {
			await drawRealReturnCdfChart();
		} finally {
			realReturnRenderInFlight = false;
			if (!realReturnRenderDestroyed && realReturnRenderAgain) {
				realReturnRenderAgain = false;
				scheduleRealReturnCdfChart();
			}
		}
	}

	async function drawRealReturnCdfChart() {
		if (!Plotly || !realReturnCdfEl) return;

		const percentileValues = realReturnPercentiles.map((point) => point.value);
		const percentileProbabilities = realReturnPercentiles.map((point) => point.probability);

		const traces = [
			{
				x: [realReturn95Low, realReturn95High, realReturn95High, realReturn95Low],
				y: [0.05, 0.05, 0.95, 0.95],
				fill: 'toself',
				fillcolor: 'rgba(148,163,184,0.18)',
				line: { width: 0 },
				type: 'scatter',
				mode: 'lines',
				hoverinfo: 'skip',
				showlegend: false
			},
			{
				x: [realReturn68Low, realReturn68High, realReturn68High, realReturn68Low],
				y: [0.16, 0.16, 0.84, 0.84],
				fill: 'toself',
				fillcolor: 'rgba(34,197,94,0.2)',
				line: { width: 0 },
				type: 'scatter',
				mode: 'lines',
				hoverinfo: 'skip',
				showlegend: false
			},
			{
				x: percentileValues,
				y: percentileProbabilities,
				xaxis: 'x2',
				type: 'scatter',
				mode: 'lines',
				line: { color: '#334155', width: 1.3 },
				hovertemplate: m.cdf_hover({ x: '%{x:.1%}', y: '%{y:.0%}' }),
				showlegend: false
			},
			{
				x: percentileValues,
				y: percentileProbabilities,
				xaxis: 'x2',
				type: 'scatter',
				mode: 'markers',
				marker: {
					size: 6,
					color: percentileValues.map((value) => (value >= 0 ? '#16a34a' : '#dc2626')),
					line: { color: '#ffffff', width: 1 }
				},
				hovertemplate: m.cdf_hover({ x: '%{x:.1%}', y: '%{y:.0%}' }),
				showlegend: false
			}
		];

		const layout = {
			height: 176,
			margin: { t: 44, l: 8, r: 8, b: 40 },
			showlegend: false,
			paper_bgcolor: 'transparent',
			plot_bgcolor: 'rgba(248,250,252,0.55)',
			xaxis: {
				showgrid: false,
				ticks: 'outside',
				ticklen: 4,
				tickcolor: '#94a3b8',
				tickmode: 'array',
				tickvals: realReturnCdfXTicks.map((tick) => tick.value),
				ticktext: realReturnCdfXTicks.map(
					(tick) => `<span style="color:${tick.color};font-weight:700">${tick.label}</span>`
				),
				tickfont: { size: 9, family: "'JetBrains Mono', monospace", color: '#64748b' },
				tickangle: 0,
				range: [
					realReturnCdfMin - realReturnCdfSpan * 0.04,
					realReturnCdfMax + realReturnCdfSpan * 0.04
				],
				fixedrange: true,
				zeroline: false
			},
			xaxis2: {
				overlaying: 'x',
				side: 'top',
				showgrid: false,
				ticks: 'inside',
				ticklen: 4,
				tickcolor: '#94a3b8',
				tickmode: 'array',
				tickvals: realReturnCdfXTicksTop.map((tick) => tick.value),
				ticktext: realReturnCdfXTicksTop.map(
					(tick) => `<span style="color:${tick.color};font-weight:700">${tick.label}</span>`
				),
				tickfont: { size: 9, family: "'JetBrains Mono', monospace", color: '#64748b' },
				tickangle: 0,
				range: [
					realReturnCdfMin - realReturnCdfSpan * 0.04,
					realReturnCdfMax + realReturnCdfSpan * 0.04
				],
				fixedrange: true,
				zeroline: false
			},
			yaxis: {
				range: [0, 1],
				showgrid: false,
				showticklabels: false,
				ticks: '',
				zeroline: false,
				fixedrange: true
			},
			shapes: [
				{
					type: 'line',
					xref: 'x',
					yref: 'paper',
					x0: 0,
					x1: 0,
					y0: 0,
					y1: 1,
					line: { color: '#334155', width: 1, dash: '2px,3px' },
					layer: 'below'
				}
			],
			font: { family: 'Inter, system-ui, sans-serif', size: 10, color: '#475569' },
			hoverlabel: { font: { family: 'Inter, system-ui, sans-serif', size: 10 } }
		};

		const config = {
			responsive: true,
			displayModeBar: false,
			staticPlot: false
		};

		await Plotly.react(realReturnCdfEl, traces, layout, config);
	}
</script>

<div class="retirement-planner">
	<div class="page-header">
		<h2>{m.app_title()}</h2>
		<LanguageSwitcher onSelect={switchLocale} />
	</div>
	<!--
		One sentence per line, rather than one paragraph left to wrap where it lands: at the
		widths this page is read at, the second sentence spilled a single word onto a line of
		its own in several languages.
	-->
	<p class="disclaimer-top">
		<span>{m.disclaimer_scope()}</span>
		<span>{m.disclaimer_projections()}</span>
	</p>
	<!--
		Provenance sits with the disclaimer rather than in the corner: both answer "what am I
		looking at and can I trust it", and the repository is the honest answer to the second.
		A `<nav>` cannot live inside a `<p>`, hence the wrapper.
	-->
	<div class="project-note">
		<span>{m.project_note()}</span>
		<nav class="project-links" aria-label={m.header_links_aria()}>
			<a
				href="https://github.com/sergeyfarin/retirement-planner"
				target="_blank"
				rel="noopener noreferrer"
			>
				{m.link_github()}
			</a>
			<a href="https://farin.nl" target="_blank" rel="noopener noreferrer">{m.link_homepage()}</a>
		</nav>
	</div>

	<div class="workspace">
		<PlannerInputPanel
			{CURRENCIES}
			bind:selectedCurrencyCode
			{selectedCurrency}
			bind:input
			{alreadyRetired}
			onAlreadyRetiredChange={setAlreadyRetired}
			bind:incomeSources
			bind:spendingPeriods
			bind:lumpSumEvents
			bind:stockBoundaryPercent
			bind:bondBoundaryPercent
			{stockAllocationPercent}
			{bondAllocationPercent}
			{bankAllocationPercent}
			investmentMetrics={activeMetrics}
			bind:parametricMetrics
			bind:parametricInflationMean
			bind:parametricInflationVariability
			bind:parametricInflationSkewness
			bind:parametricInflationKurtosis
			{selectedHistoricalRegion}
			{historicalDataLoadError}
			bind:showHistoricalMethodologyInfo
			{portfolioDisplaySkew}
			{portfolioDisplayKurt}
			{realReturnEstimate}
			{realReturnStdEstimate}
			realReturnSkewEstimate={realReturnShapeEstimate.skewness}
			realReturnKurtEstimate={realReturnShapeEstimate.kurtosis}
			{errorMessage}
			bind:realReturnCdfEl
			{fmtNum}
			{numFromEvent}
			{decimalFromEvent}
			{decimalFromPercentEvent}
			{fmtPercentInputSig3}
			{fmtPercentDisplay}
			{clamp}
			{addIncomeSource}
			{removeIncomeSource}
			{addSpendingPeriod}
			{removeSpendingPeriod}
			{addLumpSumEvent}
			{removeLumpSumEvent}
			{onStockBoundaryChange}
			{onBondBoundaryChange}
			{onInvestmentMetricChange}
			{onInflationMetricChange}
			{onSimulationSettingsChange}
			{resetStockMetricsToDefault}
			{resetBondMetricsToDefault}
			{resetBankMetricsToDefault}
			{resetInflationToDefault}
			{resetDragToDefault}
			onAssumptionsToggle={scheduleRealReturnCdfChart}
			{currentConditions}
			{applyCurrentConditions}
		/>

		<section class="right-panel">
			<div class="card status-banner" class:attention={inputsChangedSinceLastRun && !running}>
				<div class="status-row">
					<div>
						<strong>
							{#if running}
								{m.status_computing()}
							{:else if inputsChangedSinceLastRun}
								{m.status_inputs_changed()}
							{:else if resultStage === 'final'}
								{m.status_up_to_date()}
							{:else}
								{m.status_ready()}
							{/if}
						</strong>
						<p class="note">
							{#if running}
								{runStatusMessage || m.status_running_generic()}
							{:else if inputsChangedSinceLastRun}
								{m.status_note_inputs_changed()}
							{:else if resultStage === 'final'}
								{completedRunNote}
							{:else}
								{m.status_note_ready()}
							{/if}
							<br />{m.status_note_real_terms()}
						</p>
					</div>
					<div class="status-controls">
						<label>
							{m.label_simulations()}
							<input
								type="text"
								inputmode="numeric"
								value={fmtNum(input.simulations)}
								onchange={(e) => {
									input.simulations = numFromEvent(e, input.simulations);
									onSimulationSettingsChange();
								}}
							/>
						</label>
						<button
							disabled={running || (!inputsChangedSinceLastRun && resultStage === 'final')}
							onclick={() => void runSimulation()}
							title={m.btn_run_title()}
						>
							{running ? m.btn_running() : m.btn_run_monte_carlo()}
						</button>
						{#if resultStage === 'final' && !running}
							<button
								class="btn-share"
								onclick={() => void copyShareLink()}
								title={m.btn_share_title()}
							>
								{shareLinkCopied ? m.btn_link_copied() : m.btn_copy_share_link()}
							</button>
						{/if}
					</div>
				</div>
			</div>

			{#if stats}
				<div class:stale-results={inputsChangedSinceLastRun}>
					<PlannerOutputCards
						{stats}
						{input}
						{fmtCompactCurrency}
						{FI_TARGET_SUCCESS_PROBABILITY}
						{fmtNum}
						{alreadyRetired}
						{actionableRecommendations}
						simCount={lastSimulatedCount}
					/>

					<PlannerDiagnostics
						{stats}
						{input}
						simCount={lastSimulatedCount}
						{percentFormatter}
						{fmtNum}
						{fmtCompactCurrency}
						{retirementYearlySpending}
						{FI_TARGET_SUCCESS_PROBABILITY}
					/>

					<div class="chart-row">
						<PlannerTimelinePlot
							{Plotly}
							{plotReady}
							{simulation}
							{stats}
							retirementAge={input.retirementAge}
							safeWithdrawalRate={input.safeWithdrawalRate}
							{baselineFiTarget}
							{spendingPeriods}
							{lumpSumEvents}
							currencySymbol={selectedCurrency.symbol}
							{fmtCompactValue}
							{fmtHoverCompactCurrency}
						/>
						<PlannerSecondaryPlot
							{Plotly}
							{plotReady}
							{simulation}
							{stats}
							retirementAge={input.retirementAge}
							simulateUntilAge={input.simulateUntilAge}
							currencySymbol={selectedCurrency.symbol}
							{fmtCompactValue}
							{fmtHoverCompactCurrency}
						/>
					</div>
				</div>
			{/if}
		</section>
	</div>
</div>

<style>
	.stale-results {
		filter: grayscale(100%);
		opacity: 0.6;
		transition:
			filter 0.3s ease,
			opacity 0.3s ease;
		pointer-events: none;
	}
	.status-banner.attention {
		border-left: 4px solid var(--warning);
		background-color: rgba(245, 158, 11, 0.05);
	}
	.disclaimer-top {
		max-width: 60rem;
		margin: 0 0 0.75rem;
		font-size: var(--text-note);
		line-height: 1.4;
		color: var(--ink-soft);
	}

	/*
	 * A line each. `text-wrap: pretty` is the fallback for a translation long enough to wrap
	 * anyway — it keeps a lone word off the last line, which is the thing being fixed here.
	 */
	.disclaimer-top span {
		display: block;
		text-wrap: pretty;
	}

	@media (min-width: 1025px) {
		.retirement-planner {
			display: flex;
			flex-direction: column;
			height: calc(100dvh - 1.5rem);
		}

		:global(.workspace) {
			min-height: 0;
			flex: 1 1 auto;
		}
	}
</style>
