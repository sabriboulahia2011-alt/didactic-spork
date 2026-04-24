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
import { createServer } from "http";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
// ── Tool registry (populated by registerAdapterTool) ─────────────────────────
const toolRegistry = new Map();
export function registerAdapterTool(name, description, inputSchema, handler) {
    toolRegistry.set(name, { description, inputSchema, handler });
}
// ── Helpers ──────────────────────────────────────────────────────────────────
function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => resolve(body));
        req.on("error", reject);
    });
}
function json(res, status, data) {
    const payload = JSON.stringify(data);
    res.writeHead(status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
    });
    res.end(payload);
}
function buildOpenAIManifest() {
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
const sseSessions = new Map();
// ── HTTP server ───────────────────────────────────────────────────────────────
export function startAdapter(mcpServer, port = 3100) {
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
            let inputs = {};
            try {
                const body = await readBody(req);
                inputs = body ? JSON.parse(body) : {};
            }
            catch {
                json(res, 400, { error: "Invalid JSON body" });
                return;
            }
            try {
                const result = await tool.handler(inputs);
                const text = result.content.map((c) => c.text).join("\n");
                if (result.isError) {
                    json(res, 500, { error: text });
                }
                else {
                    json(res, 200, { result: text });
                }
            }
            catch (err) {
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
    httpServer.listen(port, "127.0.0.1", () => {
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
