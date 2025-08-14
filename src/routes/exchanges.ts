import { Hono } from "hono";
import * as ccxt from "ccxt";
import { agent } from "@neardefi/shade-agent-js";
import { LRUCache } from "lru-cache";
import dayjs from "dayjs";

const app = new Hono();

interface ExchangeApiKey {
  id: string;
  userId: string;
  exchange: string;
  apiKey: string;
  apiSecret: string;
  passphrase?: string;
  createdAt: string;
  lastUsed?: string;
}

interface TradingVolume {
  exchange: string;
  symbol: string;
  volume: number;
  volumeUSD: number;
  startTime: string;
  endTime: string;
}

const apiKeyCache = new LRUCache<string, ExchangeApiKey>({ max: 100, ttl: 1000 * 60 * 10 });
const exchangeClientCache = new LRUCache<string, ccxt.Exchange>({ max: 50, ttl: 1000 * 60 * 5 });

const SUPPORTED_EXCHANGES = [
  'binance',
  'coinbase',
  'kraken',
  'okx',
  'bybit',
  'gateio',
  'kucoin',
  'bitget',
  'mexc',
  'huobi'
];

app.post("/api-keys", async (c) => {
  try {
    const { userId, exchange, apiKey, apiSecret, passphrase } = await c.req.json();
    
    if (!userId || !exchange || !apiKey || !apiSecret) {
      return c.json({ error: "Missing required parameters" }, 400);
    }
    
    if (!SUPPORTED_EXCHANGES.includes(exchange)) {
      return c.json({ error: `Unsupported exchange: ${exchange}` }, 400);
    }
    
    const keyId = `${userId}-${exchange}-${Date.now()}`;
    
    const exchangeKey: ExchangeApiKey = {
      id: keyId,
      userId,
      exchange,
      apiKey,
      apiSecret,
      passphrase,
      createdAt: dayjs().toISOString()
    };
    
    const client = createExchangeClient(exchange, apiKey, apiSecret, passphrase);
    
    try {
      await client.fetchBalance();
    } catch (error) {
      return c.json({ error: "Invalid API credentials" }, 400);
    }
    
    apiKeyCache.set(keyId, exchangeKey);
    
    return c.json({
      success: true,
      keyId,
      exchange
    });
  } catch (error) {
    console.error("Error adding exchange API key:", error);
    return c.json({ error: "Failed to add API key: " + error }, 500);
  }
});

app.get("/api-keys", async (c) => {
  try {
    const userId = c.req.query("userId");
    
    if (!userId) {
      return c.json({ error: "Missing userId parameter" }, 400);
    }
    
    const keys: ExchangeApiKey[] = [];
    apiKeyCache.forEach((key) => {
      if (key.userId === userId) {
        keys.push({
          ...key,
          apiKey: "***" + key.apiKey.slice(-4),
          apiSecret: "***"
        });
      }
    });
    
    return c.json({
      keys: keys.map(k => ({
        id: k.id,
        exchange: k.exchange,
        createdAt: k.createdAt,
        lastUsed: k.lastUsed
      }))
    });
  } catch (error) {
    console.error("Error listing API keys:", error);
    return c.json({ error: "Failed to list API keys" }, 500);
  }
});

app.delete("/api-keys/:keyId", async (c) => {
  try {
    const keyId = c.req.param("keyId");
    
    if (!apiKeyCache.has(keyId)) {
      return c.json({ error: "API key not found" }, 404);
    }
    
    apiKeyCache.delete(keyId);
    exchangeClientCache.delete(keyId);
    
    return c.json({ success: true });
  } catch (error) {
    console.error("Error deleting API key:", error);
    return c.json({ error: "Failed to delete API key" }, 500);
  }
});

app.post("/volume", async (c) => {
  try {
    const { keyId, symbol, startTime, endTime } = await c.req.json();
    
    if (!keyId || !symbol) {
      return c.json({ error: "Missing required parameters" }, 400);
    }
    
    const apiKey = apiKeyCache.get(keyId);
    if (!apiKey) {
      return c.json({ error: "API key not found" }, 404);
    }
    
    let client = exchangeClientCache.get(keyId);
    if (!client) {
      client = createExchangeClient(
        apiKey.exchange,
        apiKey.apiKey,
        apiKey.apiSecret,
        apiKey.passphrase
      );
      exchangeClientCache.set(keyId, client);
    }
    
    const since = startTime ? new Date(startTime).getTime() : Date.now() - 24 * 60 * 60 * 1000;
    const until = endTime ? new Date(endTime).getTime() : Date.now();
    
    const trades = await client.fetchMyTrades(symbol, since, undefined, {
      until
    });
    
    let totalVolume = 0;
    let totalVolumeUSD = 0;
    
    for (const trade of trades) {
      totalVolume += trade.amount;
      totalVolumeUSD += trade.amount * trade.price;
    }
    
    apiKey.lastUsed = dayjs().toISOString();
    apiKeyCache.set(keyId, apiKey);
    
    const volumeData: TradingVolume = {
      exchange: apiKey.exchange,
      symbol,
      volume: totalVolume,
      volumeUSD: totalVolumeUSD,
      startTime: new Date(since).toISOString(),
      endTime: new Date(until).toISOString()
    };
    
    return c.json(volumeData);
  } catch (error) {
    console.error("Error fetching trading volume:", error);
    return c.json({ error: "Failed to fetch trading volume: " + error }, 500);
  }
});

app.get("/supported", async (c) => {
  return c.json({
    exchanges: SUPPORTED_EXCHANGES,
    tradingPairs: {
      binance: ["BTC/USDT", "ETH/USDT", "BNB/USDT"],
      coinbase: ["BTC/USD", "ETH/USD", "SOL/USD"],
      kraken: ["BTC/USD", "ETH/USD", "DOT/USD"],
      okx: ["BTC/USDT", "ETH/USDT", "OKB/USDT"],
      bybit: ["BTC/USDT", "ETH/USDT", "SOL/USDT"],
      gateio: ["BTC/USDT", "ETH/USDT", "GT/USDT"],
      kucoin: ["BTC/USDT", "ETH/USDT", "KCS/USDT"],
      bitget: ["BTC/USDT", "ETH/USDT", "BGB/USDT"],
      mexc: ["BTC/USDT", "ETH/USDT", "MX/USDT"],
      huobi: ["BTC/USDT", "ETH/USDT", "HT/USDT"]
    }
  });
});

app.get("/markets/:exchange", async (c) => {
  try {
    const exchange = c.req.param("exchange");
    
    if (!SUPPORTED_EXCHANGES.includes(exchange)) {
      return c.json({ error: `Unsupported exchange: ${exchange}` }, 400);
    }
    
    const ExchangeClass = ccxt[exchange as keyof typeof ccxt] as typeof ccxt.Exchange;
    const client = new ExchangeClass();
    
    const markets = await client.loadMarkets();
    const symbols = Object.keys(markets).filter(s => markets[s].active);
    
    return c.json({
      exchange,
      symbols: symbols.slice(0, 100),
      total: symbols.length
    });
  } catch (error) {
    console.error("Error fetching markets:", error);
    return c.json({ error: "Failed to fetch markets" }, 500);
  }
});

function createExchangeClient(
  exchange: string,
  apiKey: string,
  apiSecret: string,
  passphrase?: string
): ccxt.Exchange {
  const ExchangeClass = ccxt[exchange as keyof typeof ccxt] as typeof ccxt.Exchange;
  
  const config: any = {
    apiKey,
    secret: apiSecret,
    enableRateLimit: true
  };
  
  if (passphrase) {
    config.password = passphrase;
  }
  
  if (process.env.NODE_ENV !== "production") {
    config.sandbox = true;
  }
  
  return new ExchangeClass(config);
}

export default app;