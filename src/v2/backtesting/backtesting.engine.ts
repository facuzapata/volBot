import { createHash } from 'crypto';
import Decimal from 'decimal.js';
import {
  AccountState,
  Candle,
  isPositionOpen,
  MarketSignal,
  SimulationConfig,
  StrategyId,
  Timeframe,
  SIMULATOR_REVISION,
} from '../domain/model';
import { newAccount, PaperExecutionAdapter } from '../execution/paper-execution.adapter';
import { INTERVAL_MS, validCandle } from '../market/public-market.client';
import { MarketHistory, StrategyEngine } from '../strategy/strategy-engine';
import { RiskPolicy } from '../risk/risk-policy';
import { causalLiquidity } from '../execution/causal-liquidity';
import { strategyConfiguration, revisionFor } from '../strategy/versions';
import { validV3Parameters } from '../strategy/btc-v3.strategy';
import { validV4Parameters } from '../strategy/btc-v4.strategy';
import { validV5Parameters } from '../strategy/btc-v5.strategy';
import { shouldPublishSignal } from '../strategy/signal-cadence';
import { v5RecoverySummary } from '../risk/v5-recovery';
import { BTC_V5_FIVE_MINUTE_HISTORY } from '../strategy/btc-v5.config';
import { validV6Parameters } from '../strategy/btc-v6.config';
import { PriceObservation, validDynamicTakeProfit } from '../execution/dynamic-take-profit';

export interface BacktestOptions {
  strategy: StrategyId;
  initialCapital: number;
  maxPositions: number;
  usdtPerTrade: number;
  config?: Partial<SimulationConfig>;
  allowDataGaps?: boolean;
}
export function statistics(
  s: AccountState,
  lastPrice: number,
  equityCurve: number[] = [],
  mode?: 'PAPER' | 'LIVE',
) {
  const positions = mode
    ? s.positions.filter((p) => (p.executionMode ?? 'PAPER') === mode)
    : s.positions;
  const positionIds = new Set(positions.map((p) => p.id));
  const fills = mode ? s.fills.filter((f) => positionIds.has(f.positionId)) : s.fills;
  const orders = mode ? s.orders.filter((o) => (o.executionMode ?? 'PAPER') === mode) : s.orders;
  const scoped = mode ? { ...s, positions, fills, orders } : s;
  // A completed SELL may leave an exchange dust remainder. That position is
  // no longer an open slot, and its realized result belongs in trade totals.
  const settledDust = new Set(orders
    .filter((o) => o.side === 'SELL' && o.status === 'FILLED')
    .map((o) => o.positionId));
  const closed = positions.filter((p) => p.status === 'CLOSED' ||
    (p.status === 'DUST' && settledDust.has(p.id)));
  // Execution has already deducted acquisition costs and exit commissions.
  // Compare the stored decimal directly, without rounding small outcomes to zero.
  const wins = closed.filter((p) => new Decimal(p.realizedPnl).gt(0));
  const losses = closed.filter((p) => new Decimal(p.realizedPnl).lt(0));
  const positive = wins.reduce((n, p) => n + Number(p.realizedPnl), 0);
  const negative = -losses.reduce((n, p) => n + Number(p.realizedPnl), 0);
  const net = positions.reduce((n, p) => n + Number(p.realizedPnl), 0);
  const unrealized = positions.reduce(
    (n, p) => n + Number(p.quantity) * lastPrice - Number(p.remainingCost),
    0,
  );
  let peak = Number(s.account.initialCapital);
  let drawdown = 0;
  for (const equity of equityCurve) {
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, peak > 0 ? (peak - equity) / peak : 0);
  }
  const regimes: Record<string, { trades: number; netPnl: number }> = {};
  for (const p of closed) {
    regimes[p.regime] ??= { trades: 0, netPnl: 0 };
    regimes[p.regime].trades++;
    regimes[p.regime].netPnl += Number(p.realizedPnl);
  }
  return {
    mode: mode ?? 'PAPER',
    closedTrades: closed.length,
    winningTrades: wins.length,
    losingTrades: losses.length,
    breakevenTrades: closed.length - wins.length - losses.length,
    openPositions: positions.filter(isPositionOpen).length,
    netRealizedPnl: net,
    unrealizedPnl: unrealized,
    equity: Number(s.account.initialCapital) + net + unrealized,
    profitFactor: negative > 0 ? positive / negative : null,
    profitFactorUndefined: negative === 0,
    expectancy: closed.length ? (positive - negative) / closed.length : 0,
    winRate: closed.length ? wins.length / closed.length : 0,
    averageWin: wins.length ? positive / wins.length : 0,
    averageLoss: losses.length ? negative / losses.length : 0,
    maxDrawdown: equityCurve.length ? drawdown : null,
    averageHoldingMs: closed.length
      ? closed.reduce((n, p) => n + p.closedAt! - p.openedAt, 0) / closed.length
      : 0,
    immobilizedCapital:
      Number(scoped.account.reserved) + positions.reduce((n, p) => n + Number(p.remainingCost), 0),
    totalCommissions: fills.reduce((n, f) => n + Number(f.commissionQuote ?? f.commission), 0),
    regimes,
    v5Recovery: v5RecoverySummary(scoped),
  };
}
/** Incremental aggregation emits only complete UTC-aligned buckets. */
export class CandleAggregator {
  private pending = new Map<Timeframe, Candle[]>();
  push(c: Candle): Candle[] {
    const completed: Candle[] = [];
    for (const tf of ['5m', '1h'] as Timeframe[]) {
      const step = INTERVAL_MS[tf];
      const bucket = Math.floor(c.openTime / step) * step;
      let bars = this.pending.get(tf) || [];
      if (bars.length && Math.floor(bars[0].openTime / step) * step !== bucket) bars = [];
      bars.push(c);
      this.pending.set(tf, bars);
      if (c.closeTime === bucket + step - 1) {
        if (bars.length === step / 60000 && bars[0].openTime === bucket)
          completed.push({
            symbol: 'BTCUSDT',
            timeframe: tf,
            openTime: bucket,
            closeTime: c.closeTime,
            open: bars[0].open,
            close: c.close,
            high: Math.max(...bars.map((b) => b.high)),
            low: Math.min(...bars.map((b) => b.low)),
            volume: bars.reduce((n, b) => n + b.volume, 0),
          });
        this.pending.set(tf, []);
      }
    }
    return completed;
  }
}
export class BacktestingEngine {
  constructor(
    private readonly strategy = new StrategyEngine(),
    private readonly paper = new PaperExecutionAdapter(),
    private readonly risk = new RiskPolicy(),
  ) {}
  run(input: Candle[], options: BacktestOptions, tradeStart?: number, tradeEnd?: number,
    priceObservations?: PriceObservation[]) {
    if (
      !['legacy-v1', 'btc-v2','btc-v3','btc-v4','btc-v5','btc-v6','trend-reference'].includes(options.strategy) ||
      !Number.isFinite(options.initialCapital) ||
      options.initialCapital < 10 ||
      !Number.isInteger(options.maxPositions) ||
      options.maxPositions < 1 ||
      options.maxPositions > 20 ||
      !Number.isFinite(options.usdtPerTrade) ||
      options.usdtPerTrade < 5
    )
      throw new Error('INVALID_BACKTEST_OPTIONS');
    const candles = [...input].sort((a, b) => a.openTime - b.openTime);
    if (
      !candles.length ||
      candles.some(
        (c, i) =>
          !validCandle(c) ||
          c.timeframe !== '1m' ||
          (i > 0 &&
            (c.openTime <= candles[i - 1].openTime ||
              (!options.allowDataGaps && c.openTime !== candles[i - 1].openTime + 60000))),
      )
    )
      throw new Error('BACKTEST_REQUIRES_CONTIGUOUS_UNIQUE_BTCUSDT_1M');
    const config = strategyConfiguration(options.strategy,options.config);
    if(options.strategy==='btc-v3'&&!validV3Parameters(config.btcV3!))throw new Error('INVALID_BTC_V3_CONFIG');
    if(options.strategy==='btc-v4'&&!validV4Parameters(config.btcV4!))throw new Error('INVALID_BTC_V4_CONFIG');
    if(options.strategy==='btc-v5'&&!validV5Parameters(config.btcV5!))throw new Error('INVALID_BTC_V5_CONFIG');
    if(options.strategy==='btc-v6'&&!validV6Parameters(config.btcV6!))throw new Error('INVALID_BTC_V6_CONFIG');
    if (
      Object.entries(config).some(
        ([key, value]) =>
          typeof value === 'number' &&
          (!Number.isFinite(value) || value < 0 || (key.endsWith('Size') && value === 0)),
      ) ||
      config.feeRate > 0.01 ||
      config.slippageBps > 100 ||
      config.spreadBps > 100 ||
      config.participationRate <= 0 ||
      config.participationRate > 1 ||
      config.minQty <= 0
      || (config.buyCommissionAsset !== undefined && !['BTC','USDT'].includes(config.buyCommissionAsset))
    )
      throw new Error('INVALID_SIMULATION_CONFIG');
    if (config.v6DynamicTakeProfit && !validDynamicTakeProfit(config.v6DynamicTakeProfit))
      throw new Error('INVALID_DYNAMIC_TAKE_PROFIT_CONFIG');
    if (options.strategy === 'btc-v6' && config.v6DynamicTakeProfit && !priceObservations?.length)
      throw new Error('DYNAMIC_TP_REQUIRES_PRICE_OBSERVATIONS');
    if (priceObservations?.some((o, i) => o.symbol !== 'BTCUSDT' || !Number.isSafeInteger(o.at) ||
      !new Decimal(o.price).isFinite() || new Decimal(o.price).lte(0) ||
      (i > 0 && o.at <= priceObservations[i - 1].at)))
      throw new Error('INVALID_PRICE_OBSERVATIONS');
    let observationIndex = 0;
    const state = newAccount(
      'backtest',
      'backtest',
      options.initialCapital,
      options.maxPositions,
      options.usdtPerTrade,
    );
    state.account.entriesEnabled = true;
    const history: MarketHistory = { '1m': [], '5m': [], '1h': [] };
    const aggregator = new CandleAggregator();
    const equityCurve: number[] = [];
    let maxSimultaneous = 0;
    let eligible = false;
    let pending: MarketSignal | null = null;
    let gapCount = 0;
    let missingMinutes = 0;
    const abstentions:Record<string,number>={};
    let previousTime: number | undefined;
    for (const c of candles) {
      if (tradeEnd !== undefined && c.openTime > tradeEnd) break;
      const trading = tradeStart === undefined || c.openTime >= tradeStart;
      if (previousTime !== undefined && c.openTime !== previousTime + 60000) {
        gapCount++;
        missingMinutes += (c.openTime - previousTime) / 60000 - 1;
        pending = null;
        eligible = false;
        history['1m'] = [];
        history['5m'] = [];
        history['1h'] = [];
      }
      previousTime = c.openTime;
      const budget=causalLiquidity(c.openTime,history['1m'].at(-1),config.participationRate);
      if (pending && trading) {
        const decision = this.risk.reserve(state, pending, c.openTime);
        if (decision.accepted) {
          const o = state.orders.find((o) => o.signalId === pending!.id && o.side === 'BUY')!;
          this.paper.execute(
            state,
            o.id,
            c.open,
            c.openTime,
            budget,
            'OPEN',
          );
        }
      }
      pending = null;
      // Replay actual sampled observations in order, before evaluating this candle close.
      // Missing observations never become synthetic OHLC fills for dynamic positions.
      while (priceObservations && observationIndex < priceObservations.length &&
        priceObservations[observationIndex].at <= c.closeTime) {
        const observation = priceObservations[observationIndex++];
        if (trading && observation.at >= c.openTime) this.paper.onPrice(state, observation, budget);
      }
      // Only prior higher timeframe bars can invalidate a position during the current candle.
      if (trading) this.paper.onCandle(state, c, this.strategy.invalidated(history),()=>true,budget);
      for (const bar of [c, ...aggregator.push(c)]) {
        history[bar.timeframe].push(bar);
        history[bar.timeframe] = history[bar.timeframe].slice(bar.timeframe === '1h' ? -500 :
          bar.timeframe === '5m' && options.strategy === 'btc-v5' ? -BTC_V5_FIVE_MINUTE_HISTORY : -100);
      }
      const signal = this.strategy.evaluate(history, options.strategy, config);
      if(trading&&options.strategy==='btc-v3'&&this.strategy.lastV3Assessment?.decision==='NO_TRADE'){
        const reason=this.strategy.lastV3Assessment.reason;abstentions[reason]=(abstentions[reason]??0)+1;
      } else if (trading && (options.strategy === 'btc-v4' || options.strategy === 'btc-v5' || options.strategy === 'btc-v6') && this.strategy.lastAssessment && !this.strategy.lastAssessment.eligible) {
        const reason=this.strategy.lastAssessment.reason;abstentions[reason]=(abstentions[reason]??0)+1;
      }
      if (shouldPublishSignal(options.strategy, !!signal, eligible) && trading) pending = signal;
      eligible = !!signal;
      if (trading) {
        equityCurve.push(this.paper.equity(state, c.close).toNumber());
        maxSimultaneous = Math.max(maxSimultaneous, state.positions.filter(isPositionOpen).length);
      }
    }
    const last = candles
      .filter((c) => tradeEnd === undefined || c.openTime <= tradeEnd)
      .slice(-1)[0];
    return {
      strategy: options.strategy,
      strategyRevision: revisionFor(options.strategy),
      simulatorRevision: SIMULATOR_REVISION,
      dataQuality: {
        gapCount,
        missingMinutes,
        policy: options.allowDataGaps
          ? 'no invented bars; reset indicators; manage existing positions at next known bar'
          : 'reject gaps',
      },
      options: { ...options, config },
      datasetHash: createHash('sha256').update(JSON.stringify(candles)).digest('hex'),
      ...(priceObservations ? {
        priceObservationsHash: createHash('sha256').update(JSON.stringify(priceObservations)).digest('hex'),
        priceObservationCount: priceObservations.length,
        dynamicExitPolicy: 'sampled prices in timestamp order; prior-minute shared liquidity; no fills inferred from OHLC; no forced final liquidation',
      } : {}),
      firstTime: candles[0].openTime,
      lastTime: last.closeTime,
      tradeStart,
      tradeEnd,
      executionPolicy:
        'signal at close; entry next open; causal previous-minute volume, shared across phases; stop first on ambiguous bars; gaps use worse open; no forced final liquidation',
      metrics: { ...statistics(state, last.close, equityCurve), maxSimultaneous },
      equityCurve,
      trades: state.positions,
      orders: state.orders,
      fills: state.fills,
      ledger: state.ledger,
      decisions: state.decisions,
      abstentions,
      balance: state.account,
    };
  }
  compare(candles: Candle[], base: Omit<BacktestOptions, 'strategy'>) {
    const sorted = [...candles].sort((a, b) => a.openTime - b.openTime);
    const train = Math.floor(sorted.length * 0.7);
    const validation = Math.floor(sorted.length * 0.85);
    if (train < 1 || validation >= sorted.length) throw new Error('INSUFFICIENT_SPLIT_DATA');
    const variants: BacktestOptions[] = [
      { ...base, strategy: 'legacy-v1' },
      { ...base, strategy: 'btc-v2' },
      { ...base, strategy: 'btc-v2', config: { ...base.config, trendFilter: false } },
      { ...base, strategy: 'btc-v2', config: { ...base.config, atrMultiplier: 2 } },
      { ...base, strategy: 'btc-v2', config: { ...base.config, takeProfit: 0.008 } },
      {
        ...base,
        strategy: 'btc-v2',
        config: { ...base.config, takeProfit: 0.015, trailing: true },
      },
    ];
    return {
      splitPolicy:
        'chronological 70/15/15, independent capital, previous bars only for warmup; no automatic parameter selection',
      variants: variants.map((options) => ({
        options,
        training: this.run(sorted.slice(0, train), options),
        validation: this.run(sorted.slice(0, validation), options, sorted[train].openTime),
        outOfSample: this.run(sorted, options, sorted[validation].openTime),
      })),
    };
  }
}
