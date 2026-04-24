import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { exec } from "child_process";
import dotenv from "dotenv";
import { z } from "zod";
import { registerAdapterTool, startAdapter } from "./adapter.js";

dotenv.config();

const GO_BACKEND_URL = process.env.GO_BACKEND_URL || "http://localhost:3000";
const MCP_SHARED_SECRET = process.env.MCP_SHARED_SECRET || "";
const ADAPTER_PORT = parseInt(process.env.ADAPTER_PORT || "3100", 10);
const MAX_PROMPT_LENGTH = 10000;

const server = new McpServer({ name: "thaura-ai-mcp", version: "1.0.0" });

// ── Core AI call ──────────────────────────────────────────────────────────────

async function callThaura(
  prompt: string,
  systemPrompt?: string,
  model = "thaura",
  toolData?: Record<string, unknown>
) {
  if (!MCP_SHARED_SECRET)
    throw new Error("MCP_SHARED_SECRET is not set; backend is disabled for safety");

  if (typeof prompt !== "string" || prompt.length === 0 || prompt.length > MAX_PROMPT_LENGTH)
    throw new Error(`Prompt length invalid (1..${MAX_PROMPT_LENGTH})`);

  const allowedModels = ["thaura", "gpt-4", "gpt-4o", "gpt-3.5-turbo"];
  if (!allowedModels.includes(model)) throw new Error(`Model not allowed: ${model}`);

  const response = await fetch(`${GO_BACKEND_URL}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-MCP-SECRET": MCP_SHARED_SECRET },
    body: JSON.stringify({ prompt, systemPrompt, model, toolData }),
  });

  if (!response.ok) throw new Error(`Go backend error (${response.status}): ${await response.text()}`);

  const data = (await response.json()) as { content?: string; error?: string };
  if (data.error) throw new Error(data.error);
  return data.content || "";
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function toToolResponse(content: string) {
  return { content: [{ type: "text" as const, text: content }] };
}

function openBrowser(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cmd =
      process.platform === "win32"
        ? `start "" "${url}"`
        : process.platform === "darwin"
        ? `open "${url}"`
        : `xdg-open "${url}"`;
    exec(cmd, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Registers a tool on both:
 *  1. The MCP server (stdio transport — for Claude Desktop, Roo, JetBrains, etc.)
 *  2. The HTTP adapter  (REST+SSE   — for OpenAI, Anthropic API, Gemini, Ollama, etc.)
 */
function registerTool<T extends z.ZodRawShape>(
  name: string,
  description: string,
  schema: z.ZodObject<T>,
  handler: (inputs: z.infer<z.ZodObject<T>>) => Promise<ReturnType<typeof toToolResponse> & { isError?: boolean }>
) {
  // 1. MCP stdio
  server.registerTool(name, { description, inputSchema: schema }, handler as any);

  // 2. HTTP adapter — convert Zod schema to a plain JSON Schema object for the manifest
  const jsonSchema = zodToJsonSchema(schema);
  registerAdapterTool(name, description, jsonSchema, handler as any);
}

/** Minimal Zod → JSON Schema converter (Zod v4 compatible) */
function zodToJsonSchema(schema: z.ZodObject<any>): Record<string, unknown> {
  const shape = schema.shape as Record<string, z.ZodTypeAny>;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [key, field] of Object.entries(shape)) {
    properties[key] = zodFieldToJsonSchema(field);
    const typeName = (field as any)._def?.typeName ?? (field as any).def?.type;
    if (typeName !== "ZodOptional" && typeName !== "ZodDefault") {
      required.push(key);
    }
  }

  return { type: "object", properties, required };
}

function zodFieldToJsonSchema(field: z.ZodTypeAny): Record<string, unknown> {
  const def = (field as any)._def ?? (field as any).def ?? {};
  const typeName: string = def.typeName ?? def.type ?? "";
  const desc: string | undefined = (field as any).description ?? def.description;

  if (typeName === "ZodOptional") return zodFieldToJsonSchema(def.innerType ?? def.unwrapped);
  if (typeName === "ZodDefault") return zodFieldToJsonSchema(def.innerType);
  if (typeName === "ZodString") return { type: "string", ...(desc && { description: desc }) };
  if (typeName === "ZodNumber") return { type: "number", ...(desc && { description: desc }) };
  if (typeName === "ZodBoolean") return { type: "boolean", ...(desc && { description: desc }) };
  if (typeName === "ZodArray")
    return { type: "array", items: zodFieldToJsonSchema(def.type ?? def.element), ...(desc && { description: desc }) };
  if (typeName === "ZodObject") return zodToJsonSchema(field as z.ZodObject<any>);
  return { type: "string" };
}

// ── Tool definitions ──────────────────────────────────────────────────────────

// ask_thaura — raw prompt passthrough
registerTool(
  "ask_thaura",
  "Ask Thaura AI a question or give it a task.",
  z.object({
    prompt: z.string().describe("The prompt to send to Thaura AI"),
    systemPrompt: z.string().optional().describe("Optional system prompt"),
    model: z.string().default("thaura").describe("Model to use (default: thaura)"),
  }),
  async ({ prompt, systemPrompt, model }) => {
    try {
      return toToolResponse(await callThaura(prompt, systemPrompt, model));
    } catch (e: any) {
      return { isError: true, content: [{ type: "text" as const, text: e.message }] };
    }
  }
);

// open_browser — no AI call
registerTool(
  "open_browser",
  "Open a URL in the user's default browser.",
  z.object({ url: z.string().url().describe("The URL to open") }),
  async ({ url }) => {
    try {
      await openBrowser(url);
      return toToolResponse(`Opened browser: ${url}`);
    } catch (e: any) {
      return { isError: true, content: [{ type: "text" as const, text: `Failed: ${e.message}` }] };
    }
  }
);

// ── Template tools ────────────────────────────────────────────────────────────

const templateTools: Array<{
  name: string;
  description: string;
  schema: z.ZodObject<any>;
  buildPrompt: (i: any) => string;
  toolData: (i: any) => Record<string, unknown>;
}> = [
  {
    name: "summarize_text",
    description: "Summarize input text into a concise paragraph.",
    schema: z.object({ text: z.string().describe("Text to summarize") }),
    buildPrompt: (i) => `Summarize the following text in one clear, concise paragraph:\n\n${i.text}`,
    toolData: (i) => ({ tool: "summarize_text", input: i.text }),
  },
  {
    name: "translate_text",
    description: "Translate input text to a target language.",
    schema: z.object({
      text: z.string().describe("Text to translate"),
      targetLanguage: z.string().describe("Target language, e.g., Spanish"),
    }),
    buildPrompt: (i) => `Translate the following text into ${i.targetLanguage}:\n\n${i.text}`,
    toolData: (i) => ({ tool: "translate_text", input: i.text, targetLanguage: i.targetLanguage }),
  },
  {
    name: "extract_entities",
    description: "Extract named entities (persons, orgs, locations, dates) from text as a JSON array.",
    schema: z.object({ text: z.string().describe("Text to analyze") }),
    buildPrompt: (i) =>
      `Extract named entities (persons, organizations, locations, dates) from the following text as a JSON array:\n\n${i.text}`,
    toolData: (i) => ({ tool: "extract_entities", input: i.text }),
  },
  {
    name: "generate_headline",
    description: "Generate a catchy, SEO-friendly headline for the input text.",
    schema: z.object({ text: z.string().describe("Text to create a headline for") }),
    buildPrompt: (i) => `Write a catchy, SEO-friendly headline for the following content:\n\n${i.text}`,
    toolData: (i) => ({ tool: "generate_headline", input: i.text }),
  },
  {
    name: "expound",
    description: "Expand rough or brief text into clear, structured writing.",
    schema: z.object({ text: z.string().describe("Text to improve") }),
    buildPrompt: (i) =>
      `Rewrite and expand the following text into a clearer, more detailed, and well-structured form:\n\n${i.text}`,
    toolData: (i) => ({ tool: "expound", input: i.text }),
  },
  {
    name: "analyze_code",
    description: "Analyze code for bugs, security issues, and improvements.",
    schema: z.object({
      code: z.string().describe("Source code to analyze"),
      language: z.string().describe("Programming language, e.g., TypeScript"),
    }),
    buildPrompt: (i) =>
      `Analyze the following ${i.language} code for bugs, security issues, and improvements:\n\n\`\`\`${i.language}\n${i.code}\n\`\`\``,
    toolData: (i) => ({ tool: "analyze_code", language: i.language, codeLength: i.code.length }),
  },
  {
    name: "review_sentiment",
    description: "Analyze sentiment of text. Returns JSON: { sentiment, score, reason }.",
    schema: z.object({ text: z.string().describe("Text to analyze") }),
    buildPrompt: (i) =>
      `Analyze the sentiment of the following text. Respond with JSON: { sentiment: positive|negative|neutral, score: 0.0-1.0, reason: string }\n\n${i.text}`,
    toolData: (i) => ({ tool: "review_sentiment", input: i.text }),
  },
  {
    name: "generate_json_schema",
    description: "Generate a JSON Schema (draft-07) from a plain-English description.",
    schema: z.object({ description: z.string().describe("Plain-English description of the data structure") }),
    buildPrompt: (i) =>
      `Generate a valid JSON Schema (draft-07) for the following description. Return only the JSON schema object:\n\n${i.description}`,
    toolData: (i) => ({ tool: "generate_json_schema", description: i.description }),
  },
  {
    name: "qa_answer",
    description: "Answer a question using only the provided context document.",
    schema: z.object({
      question: z.string().describe("The question to answer"),
      context: z.string().describe("Document or text to use as context"),
    }),
    buildPrompt: (i) =>
      `Answer the following question using only the provided context. If the answer is not in the context, say so.\n\nContext:\n${i.context}\n\nQuestion: ${i.question}`,
    toolData: (i) => ({ tool: "qa_answer", question: i.question, contextLength: i.context.length }),
  },
  {
    name: "compare_texts",
    description: "Compare two texts and describe their similarities and differences.",
    schema: z.object({
      textA: z.string().describe("First text"),
      textB: z.string().describe("Second text"),
    }),
    buildPrompt: (i) =>
      `Compare the following two texts. Describe key similarities and differences in a structured way.\n\nText A:\n${i.textA}\n\nText B:\n${i.textB}`,
    toolData: (i) => ({ tool: "compare_texts", lengthA: i.textA.length, lengthB: i.textB.length }),
  },
  {
    name: "classify_text",
    description: "Classify text into one of the provided categories. Returns JSON: { category, confidence, reason }.",
    schema: z.object({
      text: z.string().describe("Text to classify"),
      categories: z.array(z.string()).describe("List of possible categories"),
    }),
    buildPrompt: (i) =>
      `Classify the following text into exactly one of these categories: ${i.categories.join(", ")}.\nRespond with JSON: { category: string, confidence: number, reason: string }\n\nText:\n${i.text}`,
    toolData: (i) => ({ tool: "classify_text", categories: i.categories }),
  },
];

templateTools.forEach(({ name, description, schema, buildPrompt, toolData }) => {
  registerTool(name, description, schema, async (inputs) => {
    try {
      return toToolResponse(await callThaura(buildPrompt(inputs), undefined, "thaura", toolData(inputs)));
    } catch (e: any) {
      return { isError: true, content: [{ type: "text" as const, text: `Error in ${name}: ${e.message}` }] };
    }
  });
});

// ── Boot ──────────────────────────────────────────────────────────────────────

async function main() {
  // 1. stdio transport (MCP clients: Claude Desktop, Roo, JetBrains, Amazon Q, etc.)
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Thaura AI MCP Server running on stdio");

  // 2. HTTP adapter (any LLM via REST or SSE)
  startAdapter(server, ADAPTER_PORT);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
