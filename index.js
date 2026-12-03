
import express from "express";
import { google } from "googleapis";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import crypto from "node:crypto";

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

const scopes = [
  "https://www.googleapis.com/auth/yt-analytics.readonly",
  "https://www.googleapis.com/auth/youtube.readonly"
];

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

const states = new Set();

app.get("/", (req, res) => {
  res.send("Fableton YouTube Analytics MCP Server is running.");
});

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});

// Start Google authorization
app.get("/auth", (req, res) => {
  if (
    !process.env.GOOGLE_CLIENT_ID ||
    !process.env.GOOGLE_CLIENT_SECRET ||
    !process.env.GOOGLE_REDIRECT_URI
  ) {
    return res.status(500).send("Google OAuth environment variables are missing.");
  }

  const state = crypto.randomBytes(24).toString("hex");
  states.add(state);

  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: scopes,
    state
  });

  res.redirect(url);
});

// Google OAuth callback
app.get("/oauth2callback", async (req, res) => {
  const { code, state } = req.query;

  if (!state || !states.has(state)) {
    return res.status(400).send("Invalid authorization state.");
  }

  states.delete(state);

  try {
    const { tokens } = await oauth2Client.getToken(code);
    
    if (!tokens.refresh_token) {
      return res.status(400).send(
        "No refresh token received. Try authorizing again."
      );
    }

    res.json({
      message: "Google authorization successful.",
      refresh_token: tokens.refresh_token,
      instruction: "Copy this token securely into Render as GOOGLE_REFRESH_TOKEN. Do not share it."
    });
  } catch (error) {
    console.error("OAuth error:", error.message);
    res.status(500).send("Google authorization failed.");
  }
});

async function getAnalytics(startDate, endDate) {
  if (!process.env.GOOGLE_REFRESH_TOKEN) {
    throw new Error("Google account is not authorized yet.");
  }

  oauth2Client.setCredentials({
    refresh_token: process.env.GOOGLE_REFRESH_TOKEN
  });

  const youtubeAnalytics = google.youtubeAnalytics({
    version: "v2",
    auth: oauth2Client
  });

  const response = await youtubeAnalytics.reports.query({
    ids: "channel==MINE",
    startDate,
    endDate,
    metrics: "views,estimatedMinutesWatched,subscribersGained",
    dimensions: "day",
    sort: "day"
  });

  return {
    columnHeaders: response.data.columnHeaders,
    rows: response.data.rows || []
  };
}

function createMcpServer() {
  const server = new McpServer({
    name: "fableton-youtube-analytics",
    version: "1.0.0"
  });

  server.registerTool(
    "get_channel_analytics",
    {
      description: "Get daily YouTube channel views, watch time in minutes, and subscribers gained.",
      inputSchema: {
        startDate: z.string().describe("Start date in YYYY-MM-DD format"),
        endDate: z.string().describe("End date in YYYY-MM-DD format")
      }
    },
    async ({ startDate, endDate }) => {
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(endDate) ||
        startDate > endDate
      ) {
        return {
          isError: true,
          content: [{ type: "text", text: "Enter valid dates in YYYY-MM-DD format." }]
        };
      }

      try {
        const result = await getAnalytics(startDate, endDate);

        return {
          content: [{
            type: "text",
            text: JSON.stringify(result, null, 2)
          }]
        };
      } catch (error) {
        console.error("Analytics error:", error.message);
        return {
          isError: true,
          content: [{
            type: "text",
            text: "Could not retrieve YouTube Analytics. Check Google authorization and API settings."
          }]
        };
      }
    }
  );

  return server;
}

// Protected MCP endpoint
app.all("/mcp", async (req, res) => {
  const expected = process.env.MCP_ACCESS_TOKEN;
  const supplied = req.headers.authorization;

  if (!expected || supplied !== `Bearer ${expected}`) {
    return res.status(401).send("Unauthorized");
  }

  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP error:", error.message);
    if (!res.headersSent) {
      res.status(500).send("MCP server error.");
    }
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Fableton MCP server running on port ${PORT}`);
});
