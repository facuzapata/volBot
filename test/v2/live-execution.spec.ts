import { createHmac } from 'crypto';
import { BinanceSpotClient } from '../../src/v2/execution/binance-spot.client';
import { LiveExecutionService } from '../../src/v2/execution/live-execution.service';
import { newAccount, PaperExecutionAdapter } from '../../src/v2/execution/paper-execution.adapter';
import { signal } from './fixtures';

const response = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;

describe('Binance LIVE execution boundary', () => {
  afterEach(() => jest.restoreAllMocks());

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
    const credentials = { getCredentials: jest.fn().mockResolvedValue({ apiKey: 'key', secret: 'secret', environment: 'TESTNET' }) };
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
});
