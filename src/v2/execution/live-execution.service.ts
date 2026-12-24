import { ConflictException, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';
import { createHash } from 'crypto';
import { AccountState, ExchangeOrder, isOrderOpen, isTargetOnlyPosition } from '../domain/model';
import { liveTradingEnabled } from '../config';
import { BinanceCredentialsService } from './binance-credentials.service';
import { BinanceOrder, BinanceSpotClient, BinanceSpotError } from './binance-spot.client';
import { PaperExecutionAdapter } from './paper-execution.adapter';

const d = (value: Decimal.Value) => new Decimal(value);
const floor = (value: Decimal.Value, step: Decimal.Value) => d(value).div(step).floor().mul(step);

const clientOrderId = (orderId: string) => `vb_${createHash('sha256').update(orderId).digest('hex').slice(0, 32)}`;
const protectionClientOrderId = (positionId: string) => `vb_sl_${createHash('sha256').update(positionId).digest('hex').slice(0, 29)}`;

const status = (value: string): ExchangeOrder['status'] => {
  if (value === 'FILLED') return 'FILLED';
  if (value === 'PARTIALLY_FILLED') return 'PARTIALLY_FILLED';
  if (value === 'CANCELED' || value === 'EXPIRED' || value === 'EXPIRED_IN_MATCH') return 'CANCELLED';
  if (value === 'REJECTED') return 'REJECTED';
  return 'PENDING';
};

@Injectable()
export class LiveExecutionService {
  constructor(
    private readonly credentials: BinanceCredentialsService,
    private readonly paper: PaperExecutionAdapter,
  ) {}

  private async client(userId: string): Promise<BinanceSpotClient> {
    const credentials = await this.credentials.getCredentials(userId);
    if (credentials.environment === 'LIVE' && !liveTradingEnabled())
      throw new ConflictException('Production LIVE trading is disabled by V2_LIVE_TRADING_ENABLED');
    return new BinanceSpotClient(credentials);
  }

  async account(userId: string) {
    return (await this.client(userId)).account();
  }

  async syncAccount(userId: string, state: AccountState): Promise<void> {
    const account = await this.account(userId);
    const usdt = account.balances.find((x) => x.asset === 'USDT');
    if (!usdt) throw new ConflictException('Binance USDT balance is unavailable');
    // Binance's free balance already excludes funds locked by submitted orders.
    // Local `reserved` remains the bot's accounting view of those same orders.
    state.account.available = d(usdt.free).toFixed(12);
    if (d(state.account.available).lt(0)) state.account.available = '0';
  }

  async execute(userId: string, state: AccountState, orderId: string, at: number): Promise<void> {
    const order = state.orders.find((x) => x.id === orderId);
    if (!order || !isOrderOpen(order) || order.executionMode !== 'LIVE') return;
    const remaining = d(order.quantity).minus(order.filledQuantity);
    if (remaining.lte(0)) return;
    const client = await this.client(userId);
    const info = await client.symbol('BTCUSDT');
    const lot = info.filters.find((x) => x.filterType === 'LOT_SIZE' || x.filterType === 'MARKET_LOT_SIZE');
    const step = d(lot?.stepSize || '0.00001');
    const quantity = floor(remaining, step);
    if (quantity.lte(0) || (lot?.minQty && quantity.lt(lot.minQty))) {
      this.paper.reject(state, orderId, at, 'BINANCE_MIN_QTY');
      return;
    }
    const id = clientOrderId(order.id);
    order.exchangeClientOrderId = id;
    try {
      if (order.side === 'SELL') await this.cancelProtection(client, state, order.positionId);
      const response = await client.marketOrder('BTCUSDT', order.side, quantity.toFixed(8), id);
      await this.applyResponse(client, state, order, response, at);
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 200) : 'BINANCE_REQUEST_UNKNOWN';
      // A completed sell can leave less than Binance's LOT_SIZE or NOTIONAL
      // filter. That is exchange dust, not an uncertain order execution. Do
      // not pause the account or leave the position in CLOSING forever.
      if (order.side === 'SELL' && this.isExpectedDustRejection(error)) {
        this.paper.reject(state, orderId, at, 'BINANCE_DUST');
      } else {
        order.status = 'UNKNOWN';
        order.rejection = message;
        state.account.entriesEnabled = false;
      }
    }
  }

  async cancel(userId: string, state: AccountState, orderId: string, at: number): Promise<void> {
    const order = state.orders.find((x) => x.id === orderId);
    if (!order || !isOrderOpen(order) || order.executionMode !== 'LIVE') return;
    const client = await this.client(userId);
    try {
      await client.cancelOrder('BTCUSDT', order.exchangeClientOrderId || clientOrderId(order.id));
      this.paper.cancel(state, orderId, at);
    } catch (error) {
      order.status = 'UNKNOWN';
      order.rejection = error instanceof Error ? error.message.slice(0, 200) : 'BINANCE_CANCEL_UNKNOWN';
      state.account.entriesEnabled = false;
    }
  }

  async reconcile(userId: string, state: AccountState, at: number): Promise<void> {
    const client = await this.client(userId);
    for (const order of state.orders.filter((x) => x.executionMode === 'LIVE' && isOrderOpen(x))) {
      const id = order.exchangeClientOrderId || clientOrderId(order.id);
      order.exchangeClientOrderId = id;
      try {
        const remote = await client.order('BTCUSDT', id);
        const trades = remote.orderId ? await client.trades('BTCUSDT', remote.orderId) : [];
        for (const trade of trades) this.paper.recordExternalFill(state, order.id, trade, at);
        order.status = status(remote.status);
        if (order.status === 'CANCELLED' || order.status === 'REJECTED') this.paper.cancel(state, order.id, at);
        if (order.status === 'FILLED') {
          this.paper.releaseExternalReservation(state, order.id);
          if (order.side === 'BUY') await this.ensureProtection(client, state, order.positionId, at);
          else {
            const position = state.positions.find((x) => x.id === order.positionId);
            if (position && d(position.quantity).eq(0) && position.status !== 'CLOSED') {
              position.status = 'CLOSED';
              position.closedAt = at;
              position.exitReason = order.reason;
            }
          }
        }
      } catch (error) {
        order.status = 'UNKNOWN';
        order.rejection = error instanceof Error ? error.message.slice(0, 200) : 'BINANCE_RECONCILIATION_UNKNOWN';
        state.account.entriesEnabled = false;
      }
    }
    for (const position of state.positions.filter((x) => x.executionMode === 'LIVE' && x.status !== 'CLOSED' && x.exchangeProtectionClientOrderId)) {
      const clientOrderId = position.exchangeProtectionClientOrderId!;
      try {
        const remote = await client.order('BTCUSDT', clientOrderId);
        if (remote.status === 'FILLED') {
          const orderId = `${position.id}:protection`;
          let order = state.orders.find((x) => x.id === orderId);
          if (!order) {
            order = { id: orderId, accountId: state.account.id, positionId: position.id, signalId: position.signalId, side: 'SELL', type: 'PROTECTION', executionMode: 'LIVE', quantity: remote.executedQty, filledQuantity: '0', reservedQuote: '0', status: 'PENDING', reason: 'STOP_LOSS', createdAt: remote.transactTime ?? at, exchangeOrderId: String(remote.orderId), exchangeClientOrderId: clientOrderId };
            state.orders.push(order);
          }
          const trades = remote.orderId ? await client.trades('BTCUSDT', remote.orderId) : [];
          for (const trade of trades) this.paper.recordExternalFill(state, order.id, trade, at);
          order.status = status(remote.status);
          position.exchangeProtectionClientOrderId = undefined;
          position.exchangeProtectionOrderId = undefined;
        } else if (remote.status === 'CANCELED' || remote.status === 'EXPIRED' || remote.status === 'REJECTED') {
          position.exchangeProtectionClientOrderId = undefined;
          position.exchangeProtectionOrderId = undefined;
        }
      } catch (error) {
        state.account.entriesEnabled = false;
        position.exchangeProtectionClientOrderId = undefined;
        position.exchangeProtectionOrderId = undefined;
        position.exitReason = error instanceof Error ? error.message.slice(0, 200) : 'BINANCE_PROTECTION_UNKNOWN';
      }
    }
  }

  private async applyResponse(client: BinanceSpotClient, state: AccountState, order: ExchangeOrder, response: BinanceOrder, at: number) {
    order.exchangeOrderId = String(response.orderId);
    const trades = response.fills?.length ? response.fills : await client.trades('BTCUSDT', response.orderId);
    for (const trade of trades) this.paper.recordExternalFill(state, order.id, trade, at);
    order.status = status(response.status);
    if (order.status === 'FILLED') {
      this.paper.releaseExternalReservation(state, order.id);
      if (order.side === 'BUY') await this.ensureProtection(client, state, order.positionId, at);
    }
  }

  private isExpectedDustRejection(error: unknown): boolean {
    if (!(error instanceof BinanceSpotError)) return false;
    return error.code === -1013 || /LOT_SIZE|MIN_NOTIONAL|NOTIONAL|min(?:imum)? quantity/i.test(error.message);
  }

  private async ensureProtection(client: BinanceSpotClient, state: AccountState, positionId: string, at: number): Promise<void> {
    const position = state.positions.find((x) => x.id === positionId);
    if (!position || d(position.quantity).lte(0)) {
      state.account.entriesEnabled = false;
      throw new Error('LIVE_POSITION_HAS_NO_STOP');
    }
    // TARGET_ONLY is an explicit exit rule: it has no stop-loss or time expiry.
    // In LIVE this intentionally leaves the position unprotected until its target exit.
    if (isTargetOnlyPosition(position)) return;
    if (d(position.stopLoss).lte(0)) {
      state.account.entriesEnabled = false;
      throw new Error('LIVE_POSITION_HAS_NO_STOP');
    }
    if (position.exchangeProtectionClientOrderId) return;
    const info = await client.symbol('BTCUSDT');
    const priceFilter = info.filters.find((x) => x.filterType === 'PRICE_FILTER');
    const lot = info.filters.find((x) => x.filterType === 'LOT_SIZE' || x.filterType === 'MARKET_LOT_SIZE');
    const tick = d(priceFilter?.tickSize || position.config.tickSize);
    const step = d(lot?.stepSize || position.config.stepSize);
    const stop = d(position.stopLoss).div(tick).floor().mul(tick);
    const quantity = floor(position.quantity, step);
    if (stop.lte(0) || quantity.lte(0) || (lot?.minQty && quantity.lt(lot.minQty))) {
      state.account.entriesEnabled = false;
      throw new Error('LIVE_INVALID_NATIVE_STOP');
    }
    const id = protectionClientOrderId(position.id);
    const remote = await client.stopLossMarket('BTCUSDT', quantity.toFixed(8), stop.toFixed(8), id);
    position.exchangeProtectionOrderId = String(remote.orderId);
    position.exchangeProtectionClientOrderId = id;
    position.stopLoss = stop.toFixed(12);
    void at;
  }

  private async cancelProtection(client: BinanceSpotClient, state: AccountState, positionId: string): Promise<void> {
    const position = state.positions.find((x) => x.id === positionId);
    if (!position?.exchangeProtectionClientOrderId) return;
    await client.cancelOrder('BTCUSDT', position.exchangeProtectionClientOrderId);
    position.exchangeProtectionClientOrderId = undefined;
    position.exchangeProtectionOrderId = undefined;
  }
}
