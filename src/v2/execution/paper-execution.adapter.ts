import { RiskPolicy } from '../risk/risk-policy';
import Decimal from 'decimal.js';
import {
  AccountState,
  Candle,
  DEFAULT_SIMULATION,
  ExchangeOrder,
  isOrderOpen,
  isPositionOpen,
  isTargetOnlyPosition,
  MarketSignal,
  CausalLiquidityBudget,
} from '../domain/model';
import { causalLiquidity, remainingLiquidity } from './causal-liquidity';
import { executionPrice } from './pricing';
import { assessExecutionRisk } from '../risk/execution-risk';
import { observeDynamicPrice, PriceObservation } from './dynamic-take-profit';
import type { BinanceTrade } from './binance-spot.client';

const d = (n: Decimal.Value) => new Decimal(n);
const str = (n: Decimal.Value) => d(n).toFixed(12);
const floor = (n: Decimal.Value, step: Decimal.Value) => d(n).div(step).floor().mul(step);
const terminal = (
  s: AccountState,
  o: ExchangeOrder,
  status: 'CANCELLED' | 'REJECTED',
  at: number,
  reason: string,
) => {
  if (!isOrderOpen(o)) return;
  o.status = status;
  o.rejection = reason;
  if (o.side === 'BUY') {
    const released = o.reservedQuote;
    s.account.available = str(d(s.account.available).plus(released));
    s.account.reserved = str(d(s.account.reserved).minus(released));
    o.reservedQuote = '0';
    s.ledger.push({
      id: `${o.id}:release`,
      orderId: o.id,
      positionId: o.positionId,
      asset: 'USDT',
      availableDelta: released,
      reservedDelta: str(d(released).neg()),
      reason,
      at,
    });
    const p = s.positions.find((x) => x.id === o.positionId)!;
    p.status = d(p.quantity).gt(0) ? 'OPEN' : 'REJECTED';
  }
};
export interface ExecutionAdapter {
  readonly mode: 'PAPER';
  execute(s: AccountState, orderId: string, price: number, at: number, liquidity?: number|CausalLiquidityBudget): void;
  cancel(s: AccountState, orderId: string, at: number): void;
}
export const EXECUTION_ADAPTER = Symbol('ExecutionAdapter');

/** Pure deterministic simulator. It has no HTTP client, credentials or exchange SDK. */
export class PaperExecutionAdapter implements ExecutionAdapter {
  readonly mode = 'PAPER' as const;

  reserve(
    s: AccountState,
    signal: MarketSignal,
    at: number,
  ): { accepted: boolean; reason: string } {
    return new RiskPolicy().reserve(s, signal, at);
  }

  execute(
    s: AccountState,
    orderId: string,
    referencePrice: number,
    at: number,
    liquidity: number|CausalLiquidityBudget = 0,
    phase:'OPEN'|'INTRABAR'|'CLOSE'|'DECISION'='DECISION',
  ): void {
    const o = s.orders.find((x) => x.id === orderId);
    if (!o || !isOrderOpen(o) || o.status === 'UNKNOWN' || at < o.createdAt) return;
    const p = s.positions.find((x) => x.id === o.positionId)!;
    const c = p.config;
    if (o.reason === 'DYNAMIC_TAKE_PROFIT' &&
      (!p.dynamicTakeProfit || o.side !== 'SELL' || o.type !== 'LIMIT' ||
        !o.limitPrice || d(o.limitPrice).lt(p.dynamicTakeProfit.originalTarget))) {
      o.deferredReason = 'DYNAMIC_TARGET_FLOOR_VIOLATION';
      return;
    }
    if(o.side==='BUY'&&at-o.createdAt>c.signalMaxAgeMs){terminal(s,o,'REJECTED',at,'STALE_ENTRY');return;}
    if(![c.tickSize,c.stepSize,c.minQty].every(v=>Number.isFinite(v)&&v>0)||![c.feeRate,c.spreadBps,c.slippageBps].every(v=>Number.isFinite(v)&&v>=0)){
      if(o.side==='BUY')terminal(s,o,'REJECTED',at,'INVALID_EXECUTION_FILTERS');else o.deferredReason='INVALID_FILTERS_NEEDS_REVIEW';return;
    }
    if(typeof liquidity!=='number'&&(!Number.isFinite(liquidity.capacity)||!Number.isFinite(liquidity.used)||liquidity.capacity<0||liquidity.used<0)){o.deferredReason='INVALID_LIQUIDITY_OBSERVATION';return;}
    const available=typeof liquidity==='number'?liquidity:remainingLiquidity(liquidity);
    if (!Number.isFinite(referencePrice) || referencePrice <= 0 || available <= 0) {o.deferredReason='NO_CAUSAL_LIQUIDITY';return;}
    if(typeof liquidity!=='number'&&(liquidity.sourceCloseTime===null||liquidity.sourceCloseTime>=liquidity.barOpenTime||at<liquidity.barOpenTime||at>=liquidity.barOpenTime+60000)){o.deferredReason='INVALID_LIQUIDITY_OBSERVATION';return;}
    if (
      o.type === 'LIMIT' &&
      o.limitPrice &&
      (o.side === 'BUY'
        ? referencePrice > Number(o.limitPrice)
        : referencePrice < Number(o.limitPrice))
    )
      return;
    const price=executionPrice(referencePrice,o.side,c,o.type==='LIMIT'?o.limitPrice:undefined);
    if (o.reason === 'DYNAMIC_TAKE_PROFIT' &&
      executionPrice(referencePrice, 'SELL', c).lt(o.limitPrice!)) {
      o.deferredReason = 'DYNAMIC_TARGET_NOT_MARKETABLE';
      return;
    }
    let qty = d(o.quantity).minus(o.filledQuantity);
    if (Number.isFinite(available)) qty = Decimal.min(qty, floor(available, c.stepSize));
    if (o.side === 'BUY')
      qty = Decimal.min(qty, floor(d(o.reservedQuote).div(price.mul(1 + (c.buyCommissionAsset === 'BTC' ? 0 : c.feeRate))), c.stepSize));
    else qty = Decimal.min(qty, d(p.quantity));
    qty = floor(qty, c.stepSize);
    if (qty.lt(c.minQty)) {
      if (o.side === 'BUY' && d(o.reservedQuote).lt(price.mul(c.minQty).mul(1 + c.feeRate)))
        terminal(s, o, 'CANCELLED', at, 'REMAINDER_UNAFFORDABLE');
      return;
    }
    const quote = qty.mul(price);
    const baseFee = o.side === 'BUY' && c.buyCommissionAsset === 'BTC';
    const feeQuote = quote.mul(c.feeRate);
    const fee = baseFee ? qty.mul(c.feeRate) : feeQuote;
    if(o.side==='BUY'){
      if(!isTargetOnlyPosition(p)&&(!Number.isFinite(p.stopDistance)||p.stopDistance<=0)){terminal(s,o,'REJECTED',at,'INVALID_EXECUTION_GEOMETRY');return;}
      const risk=assessExecutionRisk(s,p,referencePrice,price,qty,at);o.executionRisk=risk;
      if(!risk.accepted){terminal(s,o,'REJECTED',at,risk.reason);return;}
      p.executionRisk=risk;
    }
    // Notional applies to the original order, not each partial fill.
    if (d(o.filledQuantity).eq(0) && d(o.quantity).mul(price).lt(c.minNotional)) {
      terminal(s, o, 'REJECTED', at, 'FILTER_NOTIONAL');
      if (o.side === 'SELL' && d(p.quantity).gt(0)) p.status = 'DUST';
      return;
    }
    const fillId = `${o.id}:${at}:${o.filledQuantity}`;
    if (s.fills.some((f) => f.id === fillId)) return;
    const impact = (o.side === 'BUY' ? price.minus(referencePrice) : d(referencePrice).minus(price)).mul(qty);
    const spreadCost = o.type === 'LIMIT' ? d(0) : qty.mul(referencePrice).mul(c.spreadBps / 20000);
    const slipCost = o.type === 'LIMIT' ? d(0) : qty.mul(referencePrice).mul(c.slippageBps / 10000);
    s.fills.push({
      id: fillId,
      orderId: o.id,
      positionId: p.id,
      side: o.side,
      quantity: str(qty),
      price: str(price),
      quote: str(quote),
      commission: str(fee),
      commissionAsset: baseFee ? 'BTC' : 'USDT',
      commissionQuote: str(feeQuote),
      referencePrice: str(referencePrice), spreadCostQuote: str(spreadCost), slippageCostQuote: str(slipCost), roundingCostQuote: str(impact.minus(spreadCost).minus(slipCost)),
      at,
      executionPhase:phase,
      liquiditySourceCloseTime:typeof liquidity==='number'?undefined:liquidity.sourceCloseTime,
      liquidityCapacity:typeof liquidity==='number'?undefined:liquidity.capacity,
    });
    o.filledQuantity = str(d(o.filledQuantity).plus(qty));
    if (o.side === 'BUY') {
      const cost = baseFee ? quote : quote.plus(fee);
      const received = baseFee ? qty.minus(fee) : qty;
      const priorGross = p.entryGrossQuantity ?? p.entryQuantity;
      s.account.reserved = str(d(s.account.reserved).minus(cost));
      o.reservedQuote = str(d(o.reservedQuote).minus(cost));
      p.quantity = str(d(p.quantity).plus(received));
      p.entryQuantity = str(d(p.entryQuantity).plus(received));
      p.entryGrossQuantity = str(d(priorGross).plus(qty));
      p.entryQuote = str(d(p.entryQuote).plus(quote));
      p.entryReferenceQuote=str(d(p.entryReferenceQuote??0).plus(qty.mul(referencePrice)));
      p.entryFees = str(d(p.entryFees).plus(feeQuote));
      p.remainingCost = str(d(p.remainingCost).plus(cost));
      p.averageEntry = str(d(p.entryQuote).div(p.entryGrossQuantity));
      p.stopLoss=p.executionRisk!.stopPrice;
      p.takeProfit = str(((isTargetOnlyPosition(p)||p.protectionMode==='ABSOLUTE')?d(p.plannedTarget!):d(p.averageEntry).mul(1+p.targetDistance)).div(c.tickSize).ceil().mul(c.tickSize));
      p.highWater = str(Decimal.max(p.highWater, price));
      p.status = 'OPEN';
      s.ledger.push({
        id: `${fillId}:quote`,
        orderId: o.id,
        positionId: p.id,
        asset: 'USDT',
        availableDelta: '0',
        reservedDelta: str(cost.neg()),
        reason: 'BUY_WITH_FEE',
        at,
      });
      s.ledger.push({
        id: `${fillId}:base`,
        orderId: o.id,
        positionId: p.id,
        asset: 'BTC',
        availableDelta: str(qty),
        reservedDelta: '0',
        reason: 'BUY',
        at,
      });
      if (baseFee) s.ledger.push({ id: `${fillId}:base-fee`, orderId: o.id, positionId: p.id, asset: 'BTC', availableDelta: str(fee.neg()), reservedDelta: '0', reason: 'BUY_COMMISSION', at });
    } else {
      const allocatedCost = d(p.remainingCost).mul(qty).div(p.quantity);
      const proceeds = quote.minus(fee);
      const pnl = proceeds.minus(allocatedCost);
      p.remainingCost = str(d(p.remainingCost).minus(allocatedCost));
      p.quantity = str(d(p.quantity).minus(qty));
      p.realizedPnl = str(d(p.realizedPnl).plus(pnl));
      s.account.dayPnl = str(d(s.account.dayPnl).plus(pnl));
      s.account.available = str(d(s.account.available).plus(proceeds));
      s.ledger.push({
        id: `${fillId}:quote`,
        orderId: o.id,
        positionId: p.id,
        asset: 'USDT',
        availableDelta: str(proceeds),
        reservedDelta: '0',
        reason: 'SELL_NET_FEE',
        at,
      });
      s.ledger.push({
        id: `${fillId}:base`,
        orderId: o.id,
        positionId: p.id,
        asset: 'BTC',
        availableDelta: str(qty.neg()),
        reservedDelta: '0',
        reason: 'SELL',
        at,
      });
      if (d(p.quantity).eq(0)) {
        p.status = 'CLOSED';
        p.closedAt = at;
        p.exitReason = o.reason;
      } else p.status = d(o.filledQuantity).gte(o.quantity) && (d(p.quantity).lt(c.minQty) || d(p.quantity).mul(price).lt(c.minNotional)) ? 'DUST' : 'CLOSING';
      if (p.dynamicTakeProfit && p.status === 'CLOSED') p.dynamicTakeProfit.phase = 'CLOSED';
      if (p.dynamicTakeProfit && p.status === 'DUST') p.dynamicTakeProfit.phase = 'DUST';
    }
    o.status = d(o.filledQuantity).gte(o.quantity) ? 'FILLED' : 'PARTIALLY_FILLED';
    delete o.deferredReason;
    if(typeof liquidity!=='number')liquidity.used+=qty.toNumber();
    if (o.status === 'FILLED' && o.side === 'BUY') {
      const release = d(o.reservedQuote);
      s.account.available = str(d(s.account.available).plus(release));
      s.account.reserved = str(d(s.account.reserved).minus(release));
      o.reservedQuote = '0';
      s.ledger.push({
        id: `${o.id}:release`,
        orderId: o.id,
        positionId: p.id,
        asset: 'USDT',
        availableDelta: str(release),
        reservedDelta: str(release.neg()),
        reason: 'RELEASE',
        at,
      });
    }
    this.assertInvariants(s);
  }

  requestExit(
    s: AccountState,
    positionId: string,
    at: number,
    reason: string,
    type: 'MARKET' | 'LIMIT' | 'PROTECTION' = 'MARKET',
    limitPrice?: number,
  ): ExchangeOrder | undefined {
    if (type === 'LIMIT' && (!Number.isFinite(limitPrice) || Number(limitPrice) <= 0))
      throw new Error('INVALID_LIMIT_PRICE');
    const p = s.positions.find((x) => x.id === positionId);
    if (!p || !isPositionOpen(p) || d(p.quantity).lte(0)) return;
    const existing = s.orders.find(
      (o) => o.positionId === p.id && o.side === 'SELL' && isOrderOpen(o),
    );
    if (existing) return existing;
    for (const o of s.orders.filter(
      (o) => o.positionId === p.id && o.side === 'BUY' && isOrderOpen(o),
    ))
      this.cancel(s, o.id, at);
    if(floor(p.quantity,p.config.stepSize).lt(p.config.minQty)){p.status='DUST';return;}
    const id = `${p.id}:exit:${s.orders.filter((o) => o.positionId === p.id && o.side === 'SELL').length}`;
    const effectiveType = p.executionMode === 'LIVE' && type === 'LIMIT' ? 'MARKET' : type;
    const o: ExchangeOrder = {
      id,
      accountId: s.account.id,
      positionId: p.id,
      signalId: p.signalId,
      side: 'SELL',
      type: effectiveType,
      executionMode: p.executionMode ?? 'PAPER',
      limitPrice: effectiveType === 'LIMIT' && limitPrice ? str(d(limitPrice).div(p.config.tickSize).ceil().mul(p.config.tickSize)) : undefined,
      quantity: str(floor(p.quantity, p.config.stepSize)),
      filledQuantity: '0',
      reservedQuote: '0',
      status: 'PENDING',
      reason,
      createdAt: at,
    };
    s.orders.push(o);
    p.status = 'CLOSING';
    return o;
  }

  /** Chronological observations only: never infer a reversal from OHLC extrema. */
  onPrice(s: AccountState, observation: PriceObservation, liquidity: CausalLiquidityBudget | number): void {
    if (observation.symbol !== 'BTCUSDT' || !Number.isSafeInteger(observation.at) ||
      !new Decimal(observation.price).isFinite() || new Decimal(observation.price).lte(0)) return;
    for (const p of s.positions.filter((p) => p.strategy === 'btc-v6' && isTargetOnlyPosition(p) &&
      p.dynamicTakeProfit && isPositionOpen(p) && p.status !== 'DUST' && d(p.quantity).gt(0))) {
      if (observation.at <= p.openedAt) continue;
      const tracking = p.dynamicTakeProfit!;
      const pending = s.orders.find((o) => o.positionId === p.id && o.side === 'SELL' && isOrderOpen(o));
      // A manual exit owns the inventory until it completes or is cancelled.
      if (pending && pending.reason !== 'DYNAMIC_TAKE_PROFIT') continue;
      if (!observeDynamicPrice(tracking, observation, p.config.tickSize,
        p.config.spreadBps + 2 * p.config.slippageBps)) continue;
      const floorPrice = d(tracking.originalTarget).div(p.config.tickSize).ceil().mul(p.config.tickSize);
      const exit = pending ?? this.requestExit(s, p.id, observation.at, 'DYNAMIC_TAKE_PROFIT', 'LIMIT', floorPrice.toNumber());
      if (!exit) {
        if (String(p.status) === 'DUST') tracking.phase = 'DUST';
        continue;
      }
      tracking.phase = 'SELL_ORDER_PENDING';
      tracking.exitRequestedAt ??= observation.at;
      // The floor is retained even if this observation has already fallen below it.
      this.execute(s, exit.id, Number(observation.price), observation.at, liquidity, 'DECISION');
      if (String(p.status) === 'CLOSED') tracking.phase = 'CLOSED';
      if (String(p.status) === 'DUST') tracking.phase = 'DUST';
    }
  }

  onCandle(s: AccountState, candle: Candle, invalidate = false, allowEntryFills: (positionId: string) => boolean = () => true, sharedBudget?:CausalLiquidityBudget): void {
    if (candle.timeframe !== '1m' || candle.closeTime <= s.account.lastCandleTime) return;
    s.account.lastCandleTime = candle.closeTime;
    const day = new Date(candle.closeTime).toISOString().slice(0, 10);
    if (s.account.day !== day) {
      s.account.day = day;
      s.account.dayPnl = '0';
      s.account.dayStartEquity = str(this.equity(s, candle.open));
    }
    const rate=s.positions.find(isPositionOpen)?.config.participationRate??DEFAULT_SIMULATION.participationRate;
    const used=s.fills.filter(f=>f.at>=candle.openTime&&f.at<=candle.closeTime).reduce((n,f)=>n+Number(f.quantity),0);
    const budget=sharedBudget??causalLiquidity(candle.openTime,s.account.lastLiquidityObservation,rate,used);
    for (const p of s.positions.filter(isPositionOpen)) {
      if (p.openedAt >= candle.closeTime) continue;
      const targetOnly = isTargetOnlyPosition(p);
      if(!targetOnly&&d(p.quantity).gt(0)&&(!d(p.stopLoss).isFinite()||d(p.stopLoss).lte(0))){
        const exit=this.requestExit(s,p.id,candle.closeTime,'UNSAFE_PROTECTION','PROTECTION');
        if(exit && p.executionMode === 'PAPER') this.execute(s,exit.id,candle.close,candle.closeTime,budget,'CLOSE');
        continue;
      }
      // A previously submitted market entry eligible at the open exists before this bar's extremes.
      if (allowEntryFills(p.id) && !s.orders.some(o => o.positionId === p.id && o.side === 'SELL' && isOrderOpen(o))) {
        if (p.executionMode === 'PAPER')
          for (const order of s.orders.filter(o => o.positionId === p.id && o.side === 'BUY' && isOrderOpen(o) && o.createdAt <= candle.openTime))
            this.execute(s, order.id, candle.open, candle.openTime, budget,'OPEN');
      }
      const dynamic = p.strategy === 'btc-v6' && targetOnly && !!p.dynamicTakeProfit;
      const sellPending = s.orders.find(
        (o) => o.positionId === p.id && o.side === 'SELL' && isOrderOpen(o) &&
          (!dynamic || o.reason !== 'DYNAMIC_TAKE_PROFIT'),
      );
      const stopHit = !targetOnly && d(p.quantity).gt(0) && candle.low <= Number(p.stopLoss);
      const takeHit = !dynamic && d(p.quantity).gt(0) && candle.high >= Number(p.takeProfit);
      let exit = sellPending;
      if (exit?.type === 'LIMIT' && stopHit) {
        this.cancel(s, exit.id, candle.closeTime);
        exit = undefined;
      }
      let price =
        sellPending && sellPending.createdAt > candle.openTime ? candle.close : candle.open;
      // Stop wins if OHLC cannot tell which boundary was touched first. Gaps use worse open.
      const openingTakesProfit = !dynamic && d(p.quantity).gt(0) && candle.open >= Number(p.takeProfit);
      if (!exit && openingTakesProfit) {
        exit = this.requestExit(s, p.id, candle.closeTime, 'TAKE_PROFIT', 'LIMIT', Number(p.takeProfit));
        price = Number(p.takeProfit);
      } else if (!exit && stopHit) {
        exit = this.requestExit(s, p.id, candle.closeTime, 'STOP_LOSS', 'PROTECTION');
        price = Math.min(candle.open, Number(p.stopLoss));
      } else if (!exit && takeHit) {
        exit = this.requestExit(
          s,
          p.id,
          candle.closeTime,
          'TAKE_PROFIT',
          'LIMIT',
          Number(p.takeProfit),
        );
        price = Number(p.takeProfit);
      } else if (!exit && !targetOnly && ((invalidate && p.config.invalidationExit !== false) || (p.config.timeExit !== false && candle.closeTime - p.openedAt >= p.config.maxHoldingMs))) {
        exit = this.requestExit(
          s,
          p.id,
          candle.closeTime,
          invalidate && p.config.invalidationExit !== false ? 'INVALIDATION' : 'TIME_STOP',
        );
        price = candle.close;
      }
      if (exit) {
        if (exit.type === 'LIMIT')
          price = candle.high >= Number(exit.limitPrice) ? Number(exit.limitPrice) : candle.close;
        if (p.executionMode === 'PAPER')
          this.execute(s, exit.id, price, candle.closeTime, budget,exit.reason==='STOP_LOSS'||exit.reason==='TAKE_PROFIT'?'INTRABAR':'CLOSE');
      } else if (p.executionMode === 'PAPER' && allowEntryFills(p.id)) {
        for (const o of s.orders.filter(
          (o) => o.positionId === p.id && o.side === 'BUY' && isOrderOpen(o) && o.createdAt > candle.openTime,
        )) {
          this.execute(s, o.id, candle.close, candle.closeTime, budget,'CLOSE');
        }
      }
      // Update trailing only AFTER evaluating this bar, so its high cannot protect an earlier low.
      if (!targetOnly && p.config.trailing && p.status === 'OPEN') {
        p.highWater = str(Decimal.max(p.highWater, candle.close));
        if (d(p.highWater).gte(d(p.averageEntry).mul(1 + p.config.trailingActivation)))
          p.stopLoss = str(
            Decimal.max(p.stopLoss, d(p.highWater).minus(d(p.atr).mul(p.config.atrMultiplier))),
          );
      }
    }
    s.account.lastLiquidityObservation={openTime:candle.openTime,closeTime:candle.closeTime,volume:candle.volume};
    this.assertInvariants(s);
  }
  cancel(s: AccountState, orderId: string, at: number): void {
    const o = s.orders.find((x) => x.id === orderId);
    if (o) terminal(s, o, 'CANCELLED', at, 'CANCELLED');
    const p = o && s.positions.find((x) => x.id === o.positionId);
    if (p && o.side === 'SELL' && d(p.quantity).gt(0)) p.status = 'OPEN';
    this.assertInvariants(s);
  }
  reject(s: AccountState, orderId: string, at: number, reason: string): void {
    const o = s.orders.find((x) => x.id === orderId);
    if (o) terminal(s, o, 'REJECTED', at, reason);
    const p = o && s.positions.find((x) => x.id === o.positionId);
    if (p && o?.side === 'SELL') {
      if (d(p.quantity).gt(0)) {
        p.status = 'DUST';
        p.exitReason = reason;
      } else {
        p.status = 'CLOSED';
        p.closedAt = at;
        p.exitReason = reason;
      }
    }
  }
  releaseExternalReservation(s: AccountState, orderId: string): void {
    const o = s.orders.find((x) => x.id === orderId);
    if (!o || o.side !== 'BUY' || d(o.reservedQuote).lte(0)) return;
    const release = d(o.reservedQuote);
    s.account.available = str(d(s.account.available).plus(release));
    s.account.reserved = str(Decimal.max(0, d(s.account.reserved).minus(release)));
    o.reservedQuote = '0';
    s.ledger.push({ id: `${o.id}:live-release`, orderId: o.id, positionId: o.positionId, asset: 'USDT', availableDelta: str(release), reservedDelta: str(release.neg()), reason: 'LIVE_RELEASE', at: Date.now() });
    this.assertInvariants(s);
  }
  recordExternalFill(s: AccountState, orderId: string, trade: BinanceTrade, at: number): void {
    const o = s.orders.find((x) => x.id === orderId);
    const p = o && s.positions.find((x) => x.id === o.positionId);
    if (!o || !p) return;
    const fillId = `binance:${trade.id ?? trade.tradeId ?? `${orderId}:${trade.price}:${trade.qty}`}`;
    if (s.fills.some((x) => x.id === fillId)) return;
    const qty = d(trade.qty), price = d(trade.price), quote = d(trade.quoteQty || qty.mul(price));
    const fee = d(trade.commission || 0);
    if (![qty, price, quote, fee].every((x) => x.isFinite()) || qty.lte(0) || price.lte(0)) return;
    const baseFee = trade.commissionAsset === 'BTC';
    const feeQuote = trade.commissionAsset === 'USDT' ? fee : d(0);
    const received = baseFee ? Decimal.max(0, qty.minus(fee)) : qty;
    const fillAt = trade.time || at;
    s.fills.push({ id: fillId, orderId: o.id, positionId: p.id, side: o.side, quantity: str(qty), price: str(price), quote: str(quote), commission: str(fee), commissionAsset: trade.commissionAsset, commissionQuote: str(feeQuote), referencePrice: str(price), at: fillAt, executionPhase: 'DECISION' });
    o.filledQuantity = str(d(o.filledQuantity).plus(qty));
    if (o.side === 'BUY') {
      const cost = quote.plus(feeQuote);
      const priorGross = d(p.entryGrossQuantity ?? p.entryQuantity);
      s.account.reserved = str(Decimal.max(0, d(s.account.reserved).minus(cost)));
      o.reservedQuote = str(Decimal.max(0, d(o.reservedQuote).minus(cost)));
      p.quantity = str(d(p.quantity).plus(received));
      p.entryQuantity = str(d(p.entryQuantity).plus(received));
      p.entryGrossQuantity = str(priorGross.plus(qty));
      p.entryQuote = str(d(p.entryQuote).plus(quote));
      p.entryReferenceQuote = str(d(p.entryReferenceQuote ?? 0).plus(quote));
      p.entryFees = str(d(p.entryFees).plus(feeQuote));
      p.remainingCost = str(d(p.remainingCost).plus(cost));
      p.averageEntry = str(d(p.entryQuote).div(p.entryGrossQuantity));
      p.stopLoss = p.plannedStop ?? p.stopLoss;
      p.takeProfit = p.plannedTarget ?? str(d(p.averageEntry).mul(1 + p.targetDistance));
      p.highWater = str(Decimal.max(d(p.highWater), price));
      p.status = 'OPEN';
      s.ledger.push({ id: `${fillId}:quote`, orderId: o.id, positionId: p.id, asset: 'USDT', availableDelta: '0', reservedDelta: str(cost.neg()), reason: 'LIVE_BUY', at: fillAt });
      s.ledger.push({ id: `${fillId}:base`, orderId: o.id, positionId: p.id, asset: 'BTC', availableDelta: str(received), reservedDelta: '0', reason: 'LIVE_BUY', at: fillAt });
    } else {
      const priorQuantity = d(p.quantity);
      if (priorQuantity.lte(0)) return;
      const allocatedCost = d(p.remainingCost).mul(qty).div(priorQuantity);
      const proceeds = quote.minus(feeQuote);
      p.remainingCost = str(Decimal.max(0, d(p.remainingCost).minus(allocatedCost)));
      p.quantity = str(Decimal.max(0, priorQuantity.minus(qty)));
      p.realizedPnl = str(d(p.realizedPnl).plus(proceeds.minus(allocatedCost)));
      s.account.dayPnl = str(d(s.account.dayPnl).plus(proceeds.minus(allocatedCost)));
      s.account.available = str(d(s.account.available).plus(proceeds));
      s.ledger.push({ id: `${fillId}:quote`, orderId: o.id, positionId: p.id, asset: 'USDT', availableDelta: str(proceeds), reservedDelta: '0', reason: 'LIVE_SELL', at: fillAt });
      s.ledger.push({ id: `${fillId}:base`, orderId: o.id, positionId: p.id, asset: 'BTC', availableDelta: str(qty.neg()), reservedDelta: '0', reason: 'LIVE_SELL', at: fillAt });
      if (d(p.quantity).eq(0)) {
        p.status = 'CLOSED';
        p.closedAt = fillAt;
        p.exitReason = o.reason;
      } else {
        const untradable = d(p.quantity).lt(p.config.minQty) ||
          d(p.quantity).mul(price).lt(p.config.minNotional);
        p.status = untradable && d(o.filledQuantity).gte(o.quantity) ? 'DUST' : 'CLOSING';
        if (p.status === 'DUST') p.exitReason = 'BINANCE_DUST';
      }
    }
    this.assertInvariants(s);
  }
  equity(s: AccountState, price: number): Decimal {
    return d(s.account.available)
      .plus(s.account.reserved)
      .plus(s.positions.reduce((n, p) => n.plus(d(p.quantity).mul(price)), d(0)));
  }
  assertInvariants(s: AccountState): void {
    if (
      d(s.account.available).lt(-1e-9) ||
      d(s.account.reserved).lt(-1e-9) ||
      s.positions.some((p) => d(p.quantity).lt(0))
    )
      throw new Error('ACCOUNT_INVARIANT');
    const reserved = s.orders
      .filter((o) => o.side === 'BUY' && isOrderOpen(o))
      .reduce((n, o) => n.plus(o.reservedQuote), d(0));
    if (reserved.minus(s.account.reserved).abs().gt(1e-8)) throw new Error('RESERVATION_INVARIANT');
  }
}

/** Deliberately NOT a provider. Retained as a future integration boundary, with no SDK. */
export class BinanceSpotExecutionAdapter {
  execute(): never {
    throw new Error('LIVE_TRADING_COMPILED_OUT');
  }
  cancel(): never {
    throw new Error('LIVE_TRADING_COMPILED_OUT');
  }
}

export function newAccount(
  id: string,
  userId: string,
  capital = 500,
  maxPositions = 5,
  usdtPerTrade = 30,
): AccountState {
  return {
    account: {
      id,
      userId,
      initialCapital: str(capital),
      available: str(capital),
      reserved: '0',
      entriesEnabled: false,
      executionMode: 'PAPER',
      maxPositions,
      usdtPerTrade: str(usdtPerTrade),
      lastCandleTime: 0,
      day: '',
      dayStartEquity: str(capital),
      dayPnl: '0',
    },
    positions: [],
    orders: [],
    fills: [],
    ledger: [],
    decisions: [],
  };
}
