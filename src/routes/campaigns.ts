import { Hono } from "hono";
import { agent, requestSignature } from "@neardefi/shade-agent-js";
import { EscrowClient, EscrowUtils } from "@human-protocol/sdk";
import { ethers } from "ethers";
import dayjs from "dayjs";
import { LRUCache } from "lru-cache";

const app = new Hono();

interface Campaign {
  chainId: number;
  address: string;
  manifest: any;
  status: "active" | "completed" | "cancelled";
  participants: string[];
  createdAt: string;
  updatedAt: string;
}

interface VolumeRecord {
  campaignAddress: string;
  userAddress: string;
  exchange: string;
  volume: number;
  timestamp: string;
}

const campaignCache = new LRUCache<string, Campaign>({ max: 100, ttl: 1000 * 60 * 5 });
const volumeCache = new LRUCache<string, VolumeRecord[]>({ max: 500, ttl: 1000 * 60 * 5 });

app.post("/join", async (c) => {
  try {
    const { chainId, campaignAddress, userAddress } = await c.req.json();
    
    if (!chainId || !campaignAddress || !userAddress) {
      return c.json({ error: "Missing required parameters" }, 400);
    }

    const cacheKey = `${chainId}-${campaignAddress}`;
    let campaign = campaignCache.get(cacheKey);
    
    if (!campaign) {
      const rpcUrl = getRpcUrl(chainId);
      const provider = new ethers.JsonRpcProvider(rpcUrl);
      const escrowClient = await EscrowClient.build(provider);
      
      const escrowData = await escrowClient.getEscrow(campaignAddress);
      const manifestUrl = await escrowClient.getManifestUrl(campaignAddress);
      const manifestHash = await escrowClient.getManifestHash(campaignAddress);
      
      const manifestResponse = await fetch(manifestUrl);
      const manifest = await manifestResponse.json();
      
      const isValidManifest = await EscrowUtils.isValidManifest(
        manifest,
        manifestHash
      );
      
      if (!isValidManifest) {
        return c.json({ error: "Invalid campaign manifest" }, 400);
      }
      
      campaign = {
        chainId,
        address: campaignAddress,
        manifest,
        status: "active",
        participants: [],
        createdAt: dayjs().toISOString(),
        updatedAt: dayjs().toISOString()
      };
      
      campaignCache.set(cacheKey, campaign);
    }
    
    if (!campaign.participants.includes(userAddress)) {
      campaign.participants.push(userAddress);
      campaign.updatedAt = dayjs().toISOString();
      campaignCache.set(cacheKey, campaign);
    }
    
    return c.json({
      success: true,
      campaign: {
        address: campaign.address,
        chainId: campaign.chainId,
        status: campaign.status,
        manifest: campaign.manifest
      }
    });
  } catch (error) {
    console.error("Error joining campaign:", error);
    return c.json({ error: "Failed to join campaign: " + error }, 500);
  }
});

app.get("/list", async (c) => {
  try {
    const userAddress = c.req.query("userAddress");
    const status = c.req.query("status");
    
    const campaigns: Campaign[] = [];
    campaignCache.forEach((campaign) => {
      if (status && campaign.status !== status) return;
      if (userAddress && !campaign.participants.includes(userAddress)) return;
      campaigns.push(campaign);
    });
    
    return c.json({
      campaigns: campaigns.map(c => ({
        address: c.address,
        chainId: c.chainId,
        status: c.status,
        participantCount: c.participants.length,
        createdAt: c.createdAt
      })),
      total: campaigns.length
    });
  } catch (error) {
    console.error("Error listing campaigns:", error);
    return c.json({ error: "Failed to list campaigns" }, 500);
  }
});

app.get("/:address", async (c) => {
  try {
    const address = c.req.param("address");
    const chainId = parseInt(c.req.query("chainId") || "1");
    
    const cacheKey = `${chainId}-${address}`;
    const campaign = campaignCache.get(cacheKey);
    
    if (!campaign) {
      return c.json({ error: "Campaign not found" }, 404);
    }
    
    const volumeKey = `volume-${address}`;
    const volumes = volumeCache.get(volumeKey) || [];
    
    const totalVolume = volumes.reduce((sum, v) => sum + v.volume, 0);
    
    return c.json({
      campaign: {
        address: campaign.address,
        chainId: campaign.chainId,
        status: campaign.status,
        manifest: campaign.manifest,
        participants: campaign.participants,
        totalVolume,
        createdAt: campaign.createdAt,
        updatedAt: campaign.updatedAt
      }
    });
  } catch (error) {
    console.error("Error getting campaign:", error);
    return c.json({ error: "Failed to get campaign details" }, 500);
  }
});

app.post("/:address/record-volume", async (c) => {
  try {
    const address = c.req.param("address");
    const { userAddress, exchange, volume } = await c.req.json();
    
    if (!userAddress || !exchange || volume === undefined) {
      return c.json({ error: "Missing required parameters" }, 400);
    }
    
    const volumeKey = `volume-${address}`;
    const volumes = volumeCache.get(volumeKey) || [];
    
    const record: VolumeRecord = {
      campaignAddress: address,
      userAddress,
      exchange,
      volume,
      timestamp: dayjs().toISOString()
    };
    
    volumes.push(record);
    volumeCache.set(volumeKey, volumes);
    
    return c.json({
      success: true,
      record
    });
  } catch (error) {
    console.error("Error recording volume:", error);
    return c.json({ error: "Failed to record volume" }, 500);
  }
});

function getRpcUrl(chainId: number): string {
  const rpcUrls: Record<number, string> = {
    1: process.env.ETH_RPC_URL || "https://eth-mainnet.g.alchemy.com/v2/demo",
    137: process.env.POLYGON_RPC_URL || "https://polygon-rpc.com",
    56: process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org",
    11155111: process.env.SEPOLIA_RPC_URL || "https://rpc.sepolia.org"
  };
  
  return rpcUrls[chainId] || rpcUrls[1];
}

export default app;