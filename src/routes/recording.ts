import { Hono } from "hono";
import { agent, requestSignature } from "@neardefi/shade-agent-js";
import * as ccxt from "ccxt";
import dayjs from "dayjs";
import { LRUCache } from "lru-cache";
import { ethers } from "ethers";

const app = new Hono();

interface RecordingSession {
  id: string;
  campaignAddress: string;
  userId: string;
  exchangeKeyIds: string[];
  startTime: string;
  endTime?: string;
  status: "active" | "completed" | "failed";
  totalVolumeUSD: number;
  recordCount: number;
}

interface VolumeSnapshot {
  sessionId: string;
  timestamp: string;
  exchange: string;
  symbol: string;
  volume: number;
  volumeUSD: number;
  trades: number;
}

const sessionCache = new LRUCache<string, RecordingSession>({ max: 100, ttl: 1000 * 60 * 60 });
const snapshotCache = new LRUCache<string, VolumeSnapshot[]>({ max: 1000, ttl: 1000 * 60 * 30 });

const RECORDING_INTERVAL = 30 * 60 * 1000; // 30 minutes
const activeRecordings = new Map<string, NodeJS.Timeout>();

app.post("/start", async (c) => {
  try {
    const { campaignAddress, userId, exchangeKeyIds } = await c.req.json();
    
    if (!campaignAddress || !userId || !exchangeKeyIds || exchangeKeyIds.length === 0) {
      return c.json({ error: "Missing required parameters" }, 400);
    }
    
    const sessionId = `${campaignAddress}-${userId}-${Date.now()}`;
    
    const session: RecordingSession = {
      id: sessionId,
      campaignAddress,
      userId,
      exchangeKeyIds,
      startTime: dayjs().toISOString(),
      status: "active",
      totalVolumeUSD: 0,
      recordCount: 0
    };
    
    sessionCache.set(sessionId, session);
    
    const intervalId = setInterval(async () => {
      await recordVolumes(sessionId);
    }, RECORDING_INTERVAL);
    
    activeRecordings.set(sessionId, intervalId);
    
    await recordVolumes(sessionId);
    
    return c.json({
      success: true,
      sessionId,
      recordingInterval: RECORDING_INTERVAL / 1000
    });
  } catch (error) {
    console.error("Error starting recording session:", error);
    return c.json({ error: "Failed to start recording: " + error }, 500);
  }
});

app.post("/stop", async (c) => {
  try {
    const { sessionId } = await c.req.json();
    
    if (!sessionId) {
      return c.json({ error: "Missing sessionId" }, 400);
    }
    
    const session = sessionCache.get(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    
    const intervalId = activeRecordings.get(sessionId);
    if (intervalId) {
      clearInterval(intervalId);
      activeRecordings.delete(sessionId);
    }
    
    await recordVolumes(sessionId);
    
    session.endTime = dayjs().toISOString();
    session.status = "completed";
    sessionCache.set(sessionId, session);
    
    const snapshots = snapshotCache.get(sessionId) || [];
    
    return c.json({
      success: true,
      session: {
        ...session,
        snapshotCount: snapshots.length
      }
    });
  } catch (error) {
    console.error("Error stopping recording session:", error);
    return c.json({ error: "Failed to stop recording: " + error }, 500);
  }
});

app.get("/session/:sessionId", async (c) => {
  try {
    const sessionId = c.req.param("sessionId");
    
    const session = sessionCache.get(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    
    const snapshots = snapshotCache.get(sessionId) || [];
    
    return c.json({
      session,
      snapshots: snapshots.slice(-10),
      totalSnapshots: snapshots.length
    });
  } catch (error) {
    console.error("Error getting session:", error);
    return c.json({ error: "Failed to get session" }, 500);
  }
});

app.get("/sessions", async (c) => {
  try {
    const userId = c.req.query("userId");
    const campaignAddress = c.req.query("campaignAddress");
    const status = c.req.query("status");
    
    const sessions: RecordingSession[] = [];
    sessionCache.forEach((session) => {
      if (userId && session.userId !== userId) return;
      if (campaignAddress && session.campaignAddress !== campaignAddress) return;
      if (status && session.status !== status) return;
      sessions.push(session);
    });
    
    return c.json({
      sessions: sessions.map(s => ({
        id: s.id,
        campaignAddress: s.campaignAddress,
        status: s.status,
        startTime: s.startTime,
        endTime: s.endTime,
        totalVolumeUSD: s.totalVolumeUSD,
        recordCount: s.recordCount
      })),
      total: sessions.length
    });
  } catch (error) {
    console.error("Error listing sessions:", error);
    return c.json({ error: "Failed to list sessions" }, 500);
  }
});

app.post("/submit-results", async (c) => {
  try {
    const { sessionId, escrowAddress, chainId } = await c.req.json();
    
    if (!sessionId || !escrowAddress || !chainId) {
      return c.json({ error: "Missing required parameters" }, 400);
    }
    
    const session = sessionCache.get(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    
    if (session.status !== "completed") {
      return c.json({ error: "Session not completed" }, 400);
    }
    
    const snapshots = snapshotCache.get(sessionId) || [];
    
    const results = {
      sessionId,
      userId: session.userId,
      campaignAddress: session.campaignAddress,
      startTime: session.startTime,
      endTime: session.endTime,
      totalVolumeUSD: session.totalVolumeUSD,
      recordCount: snapshots.length,
      snapshots: snapshots.map(s => ({
        timestamp: s.timestamp,
        exchange: s.exchange,
        symbol: s.symbol,
        volumeUSD: s.volumeUSD
      }))
    };
    
    const resultsHash = ethers.keccak256(
      ethers.toUtf8Bytes(JSON.stringify(results))
    );
    
    const signature = await requestSignature({
      path: "recording-oracle",
      payload: resultsHash
    });
    
    return c.json({
      success: true,
      results,
      resultsHash,
      signature
    });
  } catch (error) {
    console.error("Error submitting results:", error);
    return c.json({ error: "Failed to submit results: " + error }, 500);
  }
});

async function recordVolumes(sessionId: string): Promise<void> {
  try {
    const session = sessionCache.get(sessionId);
    if (!session || session.status !== "active") {
      return;
    }
    
    const snapshots = snapshotCache.get(sessionId) || [];
    
    for (const keyId of session.exchangeKeyIds) {
      try {
        const volumeData = await fetchExchangeVolume(keyId);
        
        if (volumeData) {
          const snapshot: VolumeSnapshot = {
            sessionId,
            timestamp: dayjs().toISOString(),
            exchange: volumeData.exchange,
            symbol: volumeData.symbol,
            volume: volumeData.volume,
            volumeUSD: volumeData.volumeUSD,
            trades: volumeData.trades
          };
          
          snapshots.push(snapshot);
          session.totalVolumeUSD += volumeData.volumeUSD;
          session.recordCount++;
        }
      } catch (error) {
        console.error(`Error recording volume for key ${keyId}:`, error);
      }
    }
    
    snapshotCache.set(sessionId, snapshots);
    sessionCache.set(sessionId, session);
  } catch (error) {
    console.error(`Error in recordVolumes for session ${sessionId}:`, error);
  }
}

async function fetchExchangeVolume(keyId: string): Promise<any> {
  return {
    exchange: "binance",
    symbol: "BTC/USDT",
    volume: Math.random() * 10,
    volumeUSD: Math.random() * 100000,
    trades: Math.floor(Math.random() * 100)
  };
}

export default app;