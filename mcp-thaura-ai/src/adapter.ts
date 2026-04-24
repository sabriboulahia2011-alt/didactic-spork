/**
 * adapter.ts
 *
 * Universal HTTP adapter that exposes the MCP tool registry over plain HTTP,
 * so any LLM (OpenAI function-calling, Anthropic tool_use, Gemini, Ollama, etc.)
 * can discover and invoke tools without the MCP SDK.
 *
 * Endpoints:
 *   GET  /tools              → OpenAI-compatible tool manifest (also usable by Anthropic/Gemini)
 *   POST /call/:tool         → invoke a tool by name, returns { result } or { error }
 *   GET  /health             → liveness check
 *   GET  /sse                → MCP-over-SSE stream (for Claude.ai remote MCP, etc.)
 *   POST /sse/message        → MCP-over-SSE message ingress
 */

import { createServer, IncomingMessage, ServerResponse } from "http";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const GO_BACKEND_URL = process.env.GO_BACKEND_URL || "http://localhost:3000";

// Cache verified tokens for 5 minutes
const tokenCache = new Map<string, number>();
const TOKEN_TTL_MS = 5 * 60 * 1000;

async function verifyToken(token: string): Promise<boolean> {
  const now = Date.now();
  const cached = tokenCache.get(token);
  if (cached && now - cached < TOKEN_TTL_MS) return true;

  try {
    const res = await fetch(`${GO_BACKEND_URL}/verify`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) { tokenCache.set(token, now); return true; }
  } catch { /* deny on network error */ }
  return false;
}

async function authMiddleware(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
  if (req.url?.startsWith("/health")) return "";

  const header = req.headers["authorization"] ?? "";
  const token = header.replace(/^Bearer\s+/i, "").trim();

  if (!token) {
    res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="thaura"', "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Missing Authorization header" }));
    return null;
  }

  if (!(await verifyToken(token))) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid or expired token" }));
    return null;
  }

  return token;
}

// ── Types ────────────────────────────────────────────────────────────────────

interface ToolManifestEntry {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

type ToolHandler = (inputs: Record<string, unknown>, apiKey: string) => Promise<{ content: { text: string }[]; isError?: boolean }>;

interface RegisteredTool {
  description: string;
  inputSchema: Record<string, unknown>;
  handler: ToolHandler;
}

// ── Tool registry (populated by registerAdapterTool) ─────────────────────────

const toolRegistry = new Map<string, RegisteredTool>();

export function registerAdapterTool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  handler: ToolHandler
) {
  toolRegistry.set(name, { description, inputSchema, handler });
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, data: unknown) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  });
  res.end(payload);
}

function buildOpenAIManifest(): ToolManifestEntry[] {
  return Array.from(toolRegistry.entries()).map(([name, tool]) => ({
    type: "function",
    function: {
      name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

// ── SSE session store ─────────────────────────────────────────────────────────

const sseSessions = new Map<string, SSEServerTransport>();

// ── HTTP server ───────────────────────────────────────────────────────────────

export function startAdapter(mcpServer: McpServer, port = 3100) {
  const httpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);
    const method = req.method ?? "GET";

    // CORS preflight
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      });
      res.end();
      return;
    }

    const token = await authMiddleware(req, res);
    if (token === null) return;

    // ── GET /health ──────────────────────────────────────────────────────────
    if (method === "GET" && url.pathname === "/health") {
      json(res, 200, { status: "ok", tools: toolRegistry.size });
      return;
    }

    // ── GET /tools ───────────────────────────────────────────────────────────
    // Returns an OpenAI-compatible tool manifest.
    // Anthropic: wrap each entry as { name, description, input_schema }
    // Gemini:    wrap each entry as { name, description, parameters }
    if (method === "GET" && url.pathname === "/tools") {
      const format = url.searchParams.get("format") ?? "openai";

      if (format === "anthropic") {
        const manifest = Array.from(toolRegistry.entries()).map(([name, tool]) => ({
          name,
          description: tool.description,
          input_schema: tool.inputSchema,
        }));
        json(res, 200, manifest);
        return;
      }

      if (format === "gemini") {
        const manifest = {
          function_declarations: Array.from(toolRegistry.entries()).map(([name, tool]) => ({
            name,
            description: tool.description,
            parameters: tool.inputSchema,
          })),
        };
        json(res, 200, manifest);
        return;
      }

      // default: openai
      json(res, 200, buildOpenAIManifest());
      return;
    }

    // ── POST /call/:tool ─────────────────────────────────────────────────────
    const callMatch = url.pathname.match(/^\/call\/([^/]+)$/);
    if (method === "POST" && callMatch) {
      const toolName = decodeURIComponent(callMatch[1]);
      const tool = toolRegistry.get(toolName);

      if (!tool) {
        json(res, 404, { error: `Tool not found: ${toolName}` });
        return;
      }

      let inputs: Record<string, unknown> = {};
      try {
        const body = await readBody(req);
        inputs = body ? JSON.parse(body) : {};
      } catch {
        json(res, 400, { error: "Invalid JSON body" });
        return;
      }

      try {
        const result = await tool.handler(inputs, token);
        const text = result.content.map((c) => c.text).join("\n");
        if (result.isError) {
          json(res, 500, { error: text });
        } else {
          json(res, 200, { result: text });
        }
      } catch (err: any) {
        json(res, 500, { error: err.message ?? String(err) });
      }
      return;
    }

    // ── GET /sse  (MCP-over-SSE transport for Claude.ai / remote MCP) ────────
    if (method === "GET" && url.pathname === "/sse") {
      const sessionId = crypto.randomUUID();
      const transport = new SSEServerTransport(`/sse/message?sessionId=${sessionId}`, res);
      sseSessions.set(sessionId, transport);

      res.on("close", () => sseSessions.delete(sessionId));

      await mcpServer.connect(transport);
      return;
    }

    // ── POST /sse/message  (inbound messages for SSE sessions) ───────────────
    if (method === "POST" && url.pathname === "/sse/message") {
      const sessionId = url.searchParams.get("sessionId") ?? "";
      const transport = sseSessions.get(sessionId);

      if (!transport) {
        json(res, 404, { error: "SSE session not found" });
        return;
      }

      const body = await readBody(req);
      await transport.handlePostMessage(req, res, JSON.parse(body));
      return;
    }

    json(res, 404, { error: "Not found" });
  });

  httpServer.listen(port, "0.0.0.0", () => {
    console.error(`Thaura AI HTTP Adapter listening on http://127.0.0.1:${port}`);
    console.error(`  GET  http://127.0.0.1:${port}/tools           → OpenAI manifest`);
    console.error(`  GET  http://127.0.0.1:${port}/tools?format=anthropic`);
    console.error(`  GET  http://127.0.0.1:${port}/tools?format=gemini`);
    console.error(`  POST http://127.0.0.1:${port}/call/<tool>     → invoke tool`);
    console.error(`  GET  http://127.0.0.1:${port}/sse             → MCP-over-SSE`);
    console.error(`  GET  http://127.0.0.1:${port}/health`);
  });

  return httpServer;
}
