import * as vscode from "vscode";
import * as cp from "child_process";
import * as path from "path";
import * as fs from "fs";

// ── Process handles ───────────────────────────────────────────────────────────

let goProc: cp.ChildProcess | null = null;
let mcpProc: cp.ChildProcess | null = null;
let statusBar: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel;

// ── Config helpers ────────────────────────────────────────────────────────────

function cfg() {
  return vscode.workspace.getConfiguration("thaura");
}

/** Resolve the sibling mcp-thaura-ai folder relative to this extension */
function siblingMcpRoot(ctx: vscode.ExtensionContext): string {
  return path.resolve(ctx.extensionPath, "..", "mcp-thaura-ai");
}

function resolveMcpServerPath(ctx: vscode.ExtensionContext): string {
  const manual = cfg().get<string>("mcpServerPath") ?? "";
  if (manual) return manual;
  return path.join(siblingMcpRoot(ctx), "build", "index.js");
}

function resolveGoSourceDir(ctx: vscode.ExtensionContext): string {
  const manual = cfg().get<string>("goSourceDir") ?? "";
  if (manual) return manual;
  return path.join(siblingMcpRoot(ctx), "go");
}

function buildEnv(ctx: vscode.ExtensionContext): NodeJS.ProcessEnv {
  const apiKey = cfg().get<string>("apiKey") ?? "";
  const secret = cfg().get<string>("mcpSharedSecret") ?? "";
  const goPort = cfg().get<number>("goBackendPort") ?? 3000;
  const adapterPort = cfg().get<number>("adapterPort") ?? 3100;

  return {
    ...process.env,
    THAURA_API_KEY: apiKey,
    MCP_SHARED_SECRET: secret,
    GO_BACKEND_URL: `http://localhost:${goPort}`,
    PORT: String(goPort),
    ADAPTER_PORT: String(adapterPort),
  };
}

// ── Status bar ────────────────────────────────────────────────────────────────

function setStatus(state: "running" | "stopped" | "error") {
  const icons = { running: "$(pulse)", stopped: "$(circle-slash)", error: "$(warning)" };
  const labels = { running: "Thaura AI: Running", stopped: "Thaura AI: Stopped", error: "Thaura AI: Error" };
  statusBar.text = `${icons[state]} ${labels[state]}`;
  statusBar.tooltip = state === "running" ? "Click to stop Thaura AI MCP Server" : "Click to start Thaura AI MCP Server";
  statusBar.command = state === "running" ? "thaura.stop" : "thaura.start";
  statusBar.backgroundColor =
    state === "error" ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
}

// ── Start / Stop ──────────────────────────────────────────────────────────────

async function startServers(ctx: vscode.ExtensionContext) {
  const apiKey = cfg().get<string>("apiKey") ?? "";
  const secret = cfg().get<string>("mcpSharedSecret") ?? "";

  if (!apiKey || !secret) {
    const action = await vscode.window.showErrorMessage(
      "Thaura AI: API key and MCP shared secret must be set before starting.",
      "Configure Now"
    );
    if (action === "Configure Now") vscode.commands.executeCommand("thaura.configure");
    return;
  }

  const goDir = resolveGoSourceDir(ctx);
  const mcpPath = resolveMcpServerPath(ctx);

  if (!fs.existsSync(path.join(goDir, "main.go"))) {
    vscode.window.showErrorMessage(`Thaura AI: Go source not found at ${goDir}/main.go.`);
    return;
  }
  if (!fs.existsSync(mcpPath)) {
    vscode.window.showErrorMessage(`Thaura AI: MCP server not found at ${mcpPath}. Run npm run build first.`);
    return;
  }

  const env = buildEnv(ctx);
  const goPort = cfg().get<number>("goBackendPort") ?? 3000;
  const adapterPort = cfg().get<number>("adapterPort") ?? 3100;

  // 1. Start Go backend via `go run`
  outputChannel.appendLine(`[Go] Starting: go run ${goDir}/main.go`);
  goProc = cp.spawn("go", ["run", "main.go"], { env, cwd: goDir });
  goProc.stdout?.on("data", (d) => outputChannel.appendLine(`[Go] ${d.toString().trim()}`));
  goProc.stderr?.on("data", (d) => outputChannel.appendLine(`[Go] ${d.toString().trim()}`));
  goProc.on("exit", (code) => {
    outputChannel.appendLine(`[Go] exited with code ${code}`);
    if (mcpProc) { mcpProc.kill(); mcpProc = null; }
    setStatus("stopped");
  });

  // 2. Start MCP server (stdio — not interactive, just keep it alive)
  outputChannel.appendLine(`[MCP] Starting: node ${mcpPath}`);
  mcpProc = cp.spawn("node", [mcpPath], { env, stdio: ["ignore", "pipe", "pipe"] });
  mcpProc.stdout?.on("data", (d) => outputChannel.appendLine(`[MCP] ${d.toString().trim()}`));
  mcpProc.stderr?.on("data", (d) => outputChannel.appendLine(`[MCP] ${d.toString().trim()}`));
  mcpProc.on("exit", (code) => {
    outputChannel.appendLine(`[MCP] exited with code ${code}`);
    setStatus("stopped");
  });

  setStatus("running");
  outputChannel.show(true);

  vscode.window.showInformationMessage(
    `Thaura AI started — Go :${goPort} | Adapter :${adapterPort}`,
    "Open Adapter"
  ).then((v) => { if (v === "Open Adapter") openAdapter(); });
}

function stopServers() {
  if (mcpProc) { mcpProc.kill(); mcpProc = null; }
  if (goProc)  { goProc.kill();  goProc  = null; }
  setStatus("stopped");
  outputChannel.appendLine("[Thaura] Servers stopped.");
}

// ── Commands ──────────────────────────────────────────────────────────────────

function openAdapter() {
  const port = cfg().get<number>("adapterPort") ?? 3100;
  vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${port}/health`));
}

async function copyMcpConfig(ctx: vscode.ExtensionContext) {
  const mcpPath = resolveMcpServerPath(ctx).replace(/\\/g, "/");
  const goPort  = cfg().get<number>("goBackendPort") ?? 3000;
  const adapterPort = cfg().get<number>("adapterPort") ?? 3100;

  const config = {
    mcpServers: {
      "thaura-ai": {
        command: "node",
        args: [mcpPath],
        env: {
          THAURA_API_KEY: "<your-api-key>",
          MCP_SHARED_SECRET: "<your-shared-secret>",
          GO_BACKEND_URL: `http://localhost:${goPort}`,
          ADAPTER_PORT: String(adapterPort),
        },
      },
    },
  };

  await vscode.env.clipboard.writeText(JSON.stringify(config, null, 2));
  vscode.window.showInformationMessage("Thaura AI: MCP config copied to clipboard.");
}

async function runConfigure() {
  const apiKey = await vscode.window.showInputBox({
    title: "Thaura AI — API Key",
    prompt: "Enter your Thaura AI API key (from thaura.ai)",
    value: cfg().get<string>("apiKey") ?? "",
    password: true,
    ignoreFocusOut: true,
  });
  if (apiKey === undefined) return;

  const secret = await vscode.window.showInputBox({
    title: "Thaura AI — MCP Shared Secret",
    prompt: "Enter a shared secret (any random string, used between TS server and Go backend)",
    value: cfg().get<string>("mcpSharedSecret") ?? "",
    password: true,
    ignoreFocusOut: true,
  });
  if (secret === undefined) return;

  const target = vscode.ConfigurationTarget.Global;
  await cfg().update("apiKey", apiKey, target);
  await cfg().update("mcpSharedSecret", secret, target);

  vscode.window.showInformationMessage("Thaura AI: Configuration saved.");
}

// ── Activation ────────────────────────────────────────────────────────────────

export function activate(ctx: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel("Thaura AI");

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.show();
  setStatus("stopped");

  ctx.subscriptions.push(
    statusBar,
    outputChannel,
    vscode.commands.registerCommand("thaura.start",         () => startServers(ctx)),
    vscode.commands.registerCommand("thaura.stop",          () => stopServers()),
    vscode.commands.registerCommand("thaura.restart",       async () => { stopServers(); await startServers(ctx); }),
    vscode.commands.registerCommand("thaura.configure",     () => runConfigure()),
    vscode.commands.registerCommand("thaura.openAdapter",   () => openAdapter()),
    vscode.commands.registerCommand("thaura.copyMcpConfig", () => copyMcpConfig(ctx)),
  );

  if (cfg().get<boolean>("autoStart")) {
    startServers(ctx);
  }
}

export function deactivate() {
  stopServers();
}
