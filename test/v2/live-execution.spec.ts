import { createHmac } from 'crypto';
import { BinanceSpotClient } from '../../src/v2/execution/binance-spot.client';
import { LiveExecutionService } from '../../src/v2/execution/live-execution.service';
import { newAccount, PaperExecutionAdapter } from '../../src/v2/execution/paper-execution.adapter';
import { DEFAULT_BTC_V6 } from '../../src/v2/strategy/btc-v6.config';
import { signal } from './fixtures';

const response = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

describe('Binance LIVE execution boundary', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.V2_LIVE_TRADING_ENABLED;
  });

  it('signs private REST requests with the exact encoded query', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(response({ balances: [] }));
    const secret = 'secret-012345678901234567890123456789';
    await new BinanceSpotClient({ apiKey: 'api-key-0123456789012345', secret, environment: 'TESTNET' }).account();
    const url = String(fetchSpy.mock.calls[0][0]);
    const query = new URL(url).searchParams;
    const signature = query.get('signature');
    query.delete('signature');
    expect(signature).toBe(createHmac('sha256', secret).update(query.toString()).digest('hex'));
  });

  it('sends an idempotent market order and records Binance fills locally', async () => {
    process.env.V2_LIVE_TRADING_ENABLED = 'true';
    const state = newAccount('a', 'u', 500, 5, 30);
    state.account.entriesEnabled = true;
    const paper = new PaperExecutionAdapter();
    const sig = signal();
    sig.protection = { stopPrice: 99000, targetPrice: 101000, horizonMs: 3600000, timeframe: '1h', exitMode: 'STOP_TARGET' };
    paper.reserve(state, sig, sig.candleTime);
    state.account.executionMode = 'LIVE';
    state.positions[0].executionMode = 'LIVE';
    state.orders[0].executionMode = 'LIVE';
    const fetchSpy = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(response({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.00001', minQty: '0.00001' }] }] }))
      .mockResolvedValueOnce(response({
        symbol: 'BTCUSDT', orderId: 42, clientOrderId: 'remote', status: 'FILLED', executedQty: '0.00029', cummulativeQuoteQty: '29',
        fills: [{ tradeId: 7, price: '100000', qty: '0.00029', commission: '0.029', commissionAsset: 'USDT' }],
      }))
      .mockResolvedValueOnce(response({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'LOT_SIZE', stepSize: '0.00001', minQty: '0.00001' }] }] }))
      .mockResolvedValueOnce(response({ symbol: 'BTCUSDT', orderId: 43, clientOrderId: 'stop', status: 'NEW', executedQty: '0', cummulativeQuoteQty: '0' }));
    const credentials = { getCredentials: jest.fn().mockResolvedValue({ apiKey: 'key', secret: 'secret', environment: 'LIVE' }) };
    const live = new LiveExecutionService(credentials as never, paper);
    await live.execute('u', state, state.orders[0].id, sig.candleTime);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(state.orders[0].status).toBe('FILLED');
    expect(state.orders[0].exchangeOrderId).toBe('42');
    expect(state.fills).toHaveLength(1);
    expect(state.positions[0].status).toBe('OPEN');
    expect(state.positions[0].exchangeProtectionOrderId).toBe('43');
    await live.execute('u', state, state.orders[0].id, sig.candleTime + 1);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('allows a BTC-V6 LIVE TARGET_ONLY entry without creating a stop order', async () => {
    process.env.V2_LIVE_TRADING_ENABLED = 'true';
    const state = newAccount('v6-live', 'u', 500, 5, 30);
    state.account.entriesEnabled = true;
    state.account.executionMode = 'LIVE';
    const paper = new PaperExecutionAdapter();
    const sig = signal('v6-live-entry');
    sig.strategy = 'btc-v6';
    sig.config.btcV6 = { ...DEFAULT_BTC_V6, exitMode: 'TARGET_ONLY' };
    sig.protection = { stopPrice: 0, targetPrice: 101000, horizonMs: 0, timeframe: '5m', exitMode: 'TARGET_ONLY' };
    expect(paper.reserve(state, sig, sig.candleTime).accepted).toBe(true);
    state.positions[0].executionMode = 'LIVE';
    state.orders[0].executionMode = 'LIVE';
    jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(response({ symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.00001', minQty: '0.00001' }] }] }))
      .mockResolvedValueOnce(response({
        symbol: 'BTCUSDT', orderId: 52, clientOrderId: 'remote', status: 'FILLED', executedQty: '0.00029', cummulativeQuoteQty: '29',
        fills: [{ tradeId: 8, price: '100000', qty: '0.00029', commission: '0.029', commissionAsset: 'USDT' }],
      }));
    const credentials = { getCredentials: jest.fn().mockResolvedValue({ apiKey: 'key', secret: 'secret', environment: 'LIVE' }) };
    const live = new LiveExecutionService(credentials as never, paper);
    await live.execute('u', state, state.orders[0].id, sig.candleTime);
    expect(state.orders[0].status).toBe('FILLED');
    expect(state.positions[0].status).toBe('OPEN');
    expect(state.positions[0].protectionMode).toBe('TARGET_ONLY');
    expect(state.positions[0].exchangeProtectionOrderId).toBeUndefined();
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('classifies a sub-lot LIVE sell remainder as dust without pausing entries', async () => {
    process.env.V2_LIVE_TRADING_ENABLED = 'true';
    const state = newAccount('dust-live', 'u', 500, 2, 30);
    state.account.entriesEnabled = true;
    const paper = new PaperExecutionAdapter();
    const sig = signal('dust-live-entry');
    expect(paper.reserve(state, sig, sig.candleTime).accepted).toBe(true);
    state.account.executionMode = 'LIVE';
    const position = state.positions[0];
    position.executionMode = 'LIVE';
    position.quantity = '0.00000958';
    position.status = 'CLOSING';
    const order = {
      id: `${position.id}:exit:0`, accountId: state.account.id, positionId: position.id,
      signalId: position.signalId, side: 'SELL' as const, type: 'MARKET' as const,
      executionMode: 'LIVE' as const, quantity: position.quantity, filledQuantity: '0',
      reservedQuote: '0', status: 'PENDING' as const, reason: 'TAKE_PROFIT', createdAt: sig.candleTime,
    };
    state.orders.push(order);
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(response({
      symbols: [{ symbol: 'BTCUSDT', status: 'TRADING', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.00001', minQty: '0.00001' }] }],
    }));
    const credentials = { getCredentials: jest.fn().mockResolvedValue({ apiKey: 'key', secret: 'secret', environment: 'LIVE' }) };
    const live = new LiveExecutionService(credentials as never, paper);

    await live.execute('u', state, order.id, sig.candleTime);

    expect(order.status).toBe('REJECTED');
    expect(position.status).toBe('DUST');
    expect(state.account.entriesEnabled).toBe(true);
  });
});
