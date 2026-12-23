import { ApiService } from '../../src/v2/api/api.service';
import { newAccount } from '../../src/v2/execution/paper-execution.adapter';

describe('LIVE account mode validation', () => {
  afterEach(() => delete process.env.V2_LIVE_TRADING_ENABLED);

  function service(environment: 'LIVE' | 'TESTNET') {
    const state = newAccount('account', 'user', 500, 5, 30);
    const live = { syncAccount: jest.fn(async (_userId: string, account: typeof state) => { account.account.available = '123.45'; }) };
    const credentials = { verify: jest.fn().mockResolvedValue({ environment, verifiedAt: new Date(), configured: true }) };
    const api = Object.create(ApiService.prototype) as ApiService;
    Reflect.set(api, 'store', {
      db: { getRepository: () => ({ findOneBy: async () => ({ id: state.account.id }) }) },
      readAccount: async () => state,
      accountTransaction: async (_id: string, callback: (account: typeof state) => Promise<void>) => callback(state),
    });
    Reflect.set(api, 'credentials', credentials);
    Reflect.set(api, 'live', live);
    return { api, state, live, credentials };
  }

  it('activates BTC-V6 account execution in LIVE and then enables entries', async () => {
    process.env.V2_LIVE_TRADING_ENABLED = 'true';
    const { api, state, live } = service('LIVE');
    expect(await api.executionMode('user', 'LIVE')).toMatchObject({ executionMode: 'LIVE', entriesEnabled: false });
    expect(state.account.executionMode).toBe('LIVE');
    expect(live.syncAccount).toHaveBeenCalledTimes(1);
    expect(await api.entries('user', true)).toMatchObject({ executionMode: 'LIVE', entriesEnabled: true });
    expect(state.account.available).toBe('123.45');
  });

  it('rejects LIVE activation and entries when only Binance TESTNET is verified', async () => {
    process.env.V2_LIVE_TRADING_ENABLED = 'true';
    const { api, state } = service('TESTNET');
    await expect(api.executionMode('user', 'LIVE')).rejects.toThrow('verified Binance LIVE connection');
    expect(state.account.executionMode).toBe('PAPER');
    state.account.executionMode = 'LIVE';
    await expect(api.entries('user', true)).rejects.toThrow('verified Binance LIVE connection');
    expect(state.account.entriesEnabled).toBe(false);
  });
});
