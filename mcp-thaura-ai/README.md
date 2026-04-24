# Thaura AI MCP Server

An MCP server that allows any IDE (VS Code, JetBrains, etc.) to use Thaura AI via the Model Context Protocol.

## Prerequisites

- Node.js (v18 or later)
- A Thaura AI API key (get one at [thaura.ai](https://thaura.ai))

## Installation

1. Clone or download this repository.
2. Install dependencies:

```bash
npm install
```

### 1. Prerequisites
- Node.js (v18+)
- Go (v1.21+)

### 2. Setup
1. Clone the repository.
2. Install Node dependencies:
   ```bash
   npm install
   npm run build
   ```
3. Build the Go backend:
   ```bash
   cd go
   go mod tidy
   go build -o thaura-backend.exe
   ```

### 3. Running
You need to run **both** the Go backend and the MCP server.

1. **Start the Go Backend**:
   ```bash
   cd go
   ./thaura-backend.exe
   ```
   (Default port is 3000)

2. **Configure MCP Client**:
   Point your MCP client (Claude Desktop, etc.) to the TypeScript server:
   ```json
   "thaura-ai": {
     "command": "node",
     "args": ["d:/VSCODE/ANTIGRAVITY/mcp-thaura-ai+ext-vsix/mcp-thaura-ai/build/index.js"],
     "env": {
       "THAURA_API_KEY": "your-api-key-here",
       "GO_BACKEND_URL": "http://localhost:3000"
     }
   }
   ```

## Configuration

### Environment Variables

Create a `.env` file in the root directory (or set these in your environment):

```text
THAURA_API_KEY=your_api_key_here
```

### IDE Configuration

#### VS Code (using Claude Desktop OR Roo Code)

**Claude Desktop:**

Add this to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "thaura": {
      "command": "node",
      "args": ["d:/VSCODE/ANTIGRAVITY/mcp-thaura-ai+ext-vsix/mcp-thaura-ai/build/index.js"],
      "env": {
        "THAURA_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

**Roo Code:**

Add a new MCP server in the settings with the following:
- **Command**: `node`
- **Args**: `d:/VSCODE/ANTIGRAVITY/mcp-thaura-ai+ext-vsix/mcp-thaura-ai/build/index.js`
- **Env**: `THAURA_API_KEY=your_api_key_here`

#### JetBrains's IDEs

You can use a plugin like **MCP Client** for JetBrains. Configure it to run the same command as above.

## Usage

The server provides a tool:
- `ask_thaura(prompt: string, systemPrompt?: string, model?: string)`: Sends a request to Thaura AI.

## License

MIT
