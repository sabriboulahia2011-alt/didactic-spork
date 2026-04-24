package main

import (
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"

	"github.com/openai/openai-go"
	"github.com/openai/openai-go/option"
)

type AskRequest struct {
	Prompt       string                 `json:"prompt"`
	SystemPrompt string                 `json:"systemPrompt,omitempty"`
	Model        string                 `json:"model,omitempty"`
	ToolData     map[string]interface{} `json:"toolData,omitempty"`
}

type AskResponse struct {
	Content string `json:"content"`
	Error   string `json:"error,omitempty"`
}

func asciiToHex(in string) string {
	return hex.EncodeToString([]byte(in))
}

func hexToAscii(in string) (string, error) {
	b, err := hex.DecodeString(in)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func encodeKey(apiKey string) string {
	hexEncoded := asciiToHex(apiKey)
	b32Encoded := base32.StdEncoding.EncodeToString([]byte(hexEncoded))
	return base64.StdEncoding.EncodeToString([]byte(b32Encoded))
}

func decodeKey(coded string) (string, error) {
	base64Decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(coded))
	if err != nil {
		return "", err
	}
	b32Decoded, err := base32.StdEncoding.DecodeString(string(base64Decoded))
	if err != nil {
		return "", err
	}
	return hexToAscii(string(b32Decoded))
}

func acquireApiKey() string {
	cacheFile := ".thaura_api_key.cache"
	// 1) Direct API key from environment.
	if apiKey := os.Getenv("THAURA_API_KEY"); apiKey != "" {
		encoded := encodeKey(apiKey)
		if err := os.WriteFile(cacheFile, []byte(encoded), 0o600); err != nil {
			log.Printf("Warning: cannot save API key cache: %v", err)
		}
		return apiKey
	}

	// 2) Encrypted key provided (for mutual mechanism use-case).
	if encryptedKey := os.Getenv("THAURA_ENCRYPTED_API_KEY"); encryptedKey != "" {
		decoded, err := decodeKey(encryptedKey)
		if err != nil {
			log.Fatalf("Failed to decode THAURA_ENCRYPTED_API_KEY: %v", err)
		}
		if decoded == "" {
			log.Fatal("Decoded THAURA_ENCRYPTED_API_KEY is empty")
		}
		// rotate cache with this key.
		_ = os.Remove(cacheFile)
		if err := os.WriteFile(cacheFile, []byte(encodeKey(decoded)), 0o600); err != nil {
			log.Printf("Warning: cannot write rotated API key cache: %v", err)
		}
		return decoded
	}

	// 3) Load from cache (one-time use), then remove it.
	data, err := os.ReadFile(cacheFile)
	if err != nil {
		log.Fatal("THAURA_API_KEY not set and cache unavailable")
	}

	decoded, err := decodeKey(string(data))
	if err != nil {
		log.Fatalf("Failed to decode cached API key: %v", err)
	}
	if decoded == "" {
		log.Fatal("Decoded cached API key is empty")
	}

	if err := os.Remove(cacheFile); err != nil {
		log.Printf("Warning: cannot remove used cache file: %v", err)
	} else {
		log.Print("Cached API key used and removed to allow replacement")
	}

	return decoded
}

func main() {
	apiKey := acquireApiKey()

	sharedSecret := os.Getenv("MCP_SHARED_SECRET")
	if sharedSecret == "" {
		log.Fatal("MCP_SHARED_SECRET environment variable is not set")
	}

	client := openai.NewClient(
		option.WithAPIKey(apiKey),
		option.WithBaseURL("https://backend.thaura.ai/v1"),
	)

	allowedModels := map[string]bool{
		"thaura":        true,
		"gpt-4":         true,
		"gpt-4o":        true,
		"gpt-3.5-turbo": true,
	}

	// GET /verify — validate a bearer token (API key or Thaura session token)
	http.HandleFunc("/verify", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		// Only allow calls from localhost (adapter lives on same machine)
		if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
			if host != "127.0.0.1" && host != "::1" && host != "localhost" {
				http.Error(w, "Forbidden", http.StatusForbidden)
				return
			}
		}

		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		if token == "" {
			http.Error(w, "Missing token", http.StatusUnauthorized)
			return
		}

		// Validate by calling Thaura backend with the token as the API key.
		// A minimal /models or /health probe — if it returns 200 the token is valid.
		probe, err := http.NewRequestWithContext(r.Context(), http.MethodGet,
			"https://backend.thaura.ai/v1/models", nil)
		if err != nil {
			http.Error(w, "Internal error", http.StatusInternalServerError)
			return
		}
		probe.Header.Set("Authorization", "Bearer "+token)

		resp, err := http.DefaultClient.Do(probe)
		if err != nil || resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			http.Error(w, "Invalid token", http.StatusUnauthorized)
			return
		}
		resp.Body.Close()

		w.WriteHeader(http.StatusOK)
	})

	// GET /tools — advertise backend capabilities to any LLM integration
	http.HandleFunc("/tools", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}
		tools := []map[string]interface{}{
			{
				"name":        "ask",
				"description": "Send a prompt to Thaura AI and get a completion.",
				"parameters": map[string]interface{}{
					"type": "object",
					"properties": map[string]interface{}{
						"prompt":       map[string]string{"type": "string", "description": "User prompt"},
						"systemPrompt": map[string]string{"type": "string", "description": "Optional system prompt"},
						"model":        map[string]string{"type": "string", "description": "Model name (default: thaura)"},
					},
					"required": []string{"prompt"},
				},
			},
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		json.NewEncoder(w).Encode(tools)
	})

	http.HandleFunc("/ask", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		if r.Header.Get("X-MCP-SECRET") != sharedSecret {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}


		r.Body = http.MaxBytesReader(w, r.Body, 20*1024)
		var req AskRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		if req.ToolData != nil {
			if toolName, ok := req.ToolData["tool"].(string); ok {
				log.Printf("Tool call: %s | data: %v", toolName, req.ToolData)
			}
		}

		model := "thaura"
		if req.Model != "" {
			model = req.Model
		}

		if !allowedModels[model] {
			response := AskResponse{Error: "Unallowed model"}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(response)
			return
		}

		if len(req.Prompt) == 0 || len(req.Prompt) > 10000 {
			response := AskResponse{Error: "Prompt length invalid"}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(response)
			return
		}

		messages := []openai.ChatCompletionMessageParamUnion{}
		if req.SystemPrompt != "" {
			messages = append(messages, openai.SystemMessage(req.SystemPrompt))
		}
		messages = append(messages, openai.UserMessage(req.Prompt))

		// Attempting direct assignment without openai.F or openai.String
		// Since F is undefined and String is incompatible with shared.ChatModel
		params := openai.ChatCompletionNewParams{
			Model:    openai.ChatModel(model),
			Messages: messages,
		}

		resp, err := client.Chat.Completions.New(r.Context(), params)

		var response AskResponse
		if err != nil {
			response.Error = fmt.Sprintf("Error calling Thaura AI: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
		} else {
			response.Content = resp.Choices[0].Message.Content
		}

		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(response)
	})

	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}

	fmt.Printf("Go Backend listening on :%s...\n", port)
	log.Fatal(http.ListenAndServe(":"+port, nil))
}
