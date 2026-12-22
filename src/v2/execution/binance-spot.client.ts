import { createHmac } from 'crypto';

export type BinanceEnvironment = 'TESTNET' | 'LIVE';
export type BinanceCredentials = { apiKey: string; secret: string; environment: BinanceEnvironment };

export type BinanceBalance = { asset: string; free: string; locked: string };
export type BinanceAccount = { balances: BinanceBalance[] };
export type BinanceTrade = {
  id?: number;
  tradeId?: number;
  orderId?: number;
  price: string;
  qty: string;
  quoteQty?: string;
  commission: string;
  commissionAsset: string;
  time?: number;
};
export type BinanceOrder = {
  symbol: string;
  orderId: number;
  clientOrderId: string;
  status: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  transactTime?: number;
  fills?: BinanceTrade[];
};
export type BinanceFilter = { filterType: string; stepSize?: string; minQty?: string; tickSize?: string; minNotional?: string; notional?: string };
export type BinanceSymbolInfo = { symbol: string; status: string; filters: BinanceFilter[] };

export class BinanceSpotError extends Error {
  constructor(readonly status: number, readonly code: number | undefined, message: string) {
    super(message);
    this.name = 'BinanceSpotError';
  }
}

const baseUrl = (environment: BinanceEnvironment) =>
  environment === 'TESTNET' ? 'https://testnet.binance.vision' : 'https://api.binance.com';

const signedQuery = (credentials: BinanceCredentials, params: URLSearchParams): URLSearchParams => {
  params.set('timestamp', String(Date.now()));
  params.set('recvWindow', '5000');
  params.set('signature', createHmac('sha256', credentials.secret).update(params.toString()).digest('hex'));
  return params;
};

export class BinanceSpotClient {
  constructor(private readonly credentials: BinanceCredentials) {}

  private async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, params: URLSearchParams, signed: boolean): Promise<T> {
    const query = signed ? signedQuery(this.credentials, params) : params;
    const url = `${baseUrl(this.credentials.environment)}${path}?${query.toString()}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: { 'X-MBX-APIKEY': this.credentials.apiKey },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new BinanceSpotError(0, undefined, 'Binance request unavailable');
    }
    const body = await response.json().catch(() => null) as T | { code?: number; msg?: string } | null;
    if (!response.ok) {
      const error = body as { code?: number; msg?: string } | null;
      throw new BinanceSpotError(response.status, error?.code, error?.msg?.slice(0, 200) || 'Binance request rejected');
    }
    return body as T;
  }

  async account(): Promise<BinanceAccount> {
    return this.request<BinanceAccount>('GET', '/api/v3/account', new URLSearchParams(), true);
  }

  async symbol(symbol: string): Promise<BinanceSymbolInfo> {
    const response = await this.request<BinanceSymbolInfo | { symbols?: BinanceSymbolInfo[] }>(
      'GET', '/api/v3/exchangeInfo', new URLSearchParams({ symbol }), false,
    );
    if ('symbols' in response) {
      const first = response.symbols?.[0];
      if (!first) throw new Error(`Binance symbol not found: ${symbol}`);
      return first;
    }
    return response as BinanceSymbolInfo;
  }

  async marketOrder(symbol: string, side: 'BUY' | 'SELL', quantity: string, clientOrderId: string): Promise<BinanceOrder> {
    return this.request<BinanceOrder>('POST', '/api/v3/order', new URLSearchParams({
      symbol, side, type: 'MARKET', quantity, newClientOrderId: clientOrderId, newOrderRespType: 'FULL',
    }), true);
  }

  async stopLossMarket(symbol: string, quantity: string, stopPrice: string, clientOrderId: string): Promise<BinanceOrder> {
    return this.request<BinanceOrder>('POST', '/api/v3/order', new URLSearchParams({
      symbol, side: 'SELL', type: 'STOP_LOSS', quantity, stopPrice,
      newClientOrderId: clientOrderId, newOrderRespType: 'RESULT',
    }), true);
  }

  async cancelOrder(symbol: string, clientOrderId: string): Promise<BinanceOrder> {
    return this.request<BinanceOrder>('DELETE', '/api/v3/order', new URLSearchParams({
      symbol, origClientOrderId: clientOrderId,
    }), true);
  }

  async order(symbol: string, clientOrderId: string): Promise<BinanceOrder> {
    return this.request<BinanceOrder>('GET', '/api/v3/order', new URLSearchParams({
      symbol, origClientOrderId: clientOrderId,
    }), true);
  }

  async trades(symbol: string, orderId: number): Promise<BinanceTrade[]> {
    return this.request<BinanceTrade[]>('GET', '/api/v3/myTrades', new URLSearchParams({
      symbol, orderId: String(orderId), limit: '1000',
    }), true);
  }
}
