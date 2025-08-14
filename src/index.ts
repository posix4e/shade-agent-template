import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { cors } from "hono/cors";
import dotenv from "dotenv";

// Load environment variables from .env file (only needed for local development)
if (process.env.NODE_ENV !== "production") {
  dotenv.config({ path: ".env.development.local" });
}

// Import routes
import ethAccount from "./routes/ethAccount";
import agentAccount from "./routes/agentAccount";
import transaction from "./routes/transaction";
import campaigns from "./routes/campaigns";
import exchanges from "./routes/exchanges";
import recording from "./routes/recording";

const app = new Hono();

// Configure CORS to restrict access to the server
app.use(cors());

// Health check
app.get("/", (c) => c.json({ 
  message: "HUFI Recording Oracle is running",
  version: "1.0.0",
  endpoints: {
    campaigns: "/api/campaigns",
    exchanges: "/api/exchanges",
    recording: "/api/recording",
    agent: "/api/agent-account",
    ethereum: "/api/eth-account"
  }
}));

// Original routes
app.route("/api/eth-account", ethAccount);
app.route("/api/agent-account", agentAccount);
app.route("/api/transaction", transaction);

// HUFI Recording Oracle routes
app.route("/api/campaigns", campaigns);
app.route("/api/exchanges", exchanges);
app.route("/api/recording", recording);

// Start the server
const port = Number(process.env.PORT || "3000");

console.log(`HUFI Recording Oracle running on port ${port}`);

serve({ fetch: app.fetch, port });
