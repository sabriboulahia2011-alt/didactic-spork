# ── Stage 1: Build Go backend ─────────────────────────────────────────────────
FROM golang:1.21-alpine AS go-builder
WORKDIR /app/go
COPY go/go.mod go/go.sum ./
RUN go mod download
COPY go/main.go ./
RUN go build -o thaura-backend .

# ── Stage 2: Build Node.js adapter ────────────────────────────────────────────
FROM node:20-alpine AS node-builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# ── Stage 3: Runtime ───────────────────────────────────────────────────────────
FROM node:20-alpine
RUN apk add --no-cache supervisor

WORKDIR /app

# Copy Go binary
COPY --from=go-builder /app/go/thaura-backend ./thaura-backend

# Copy Node build
COPY --from=node-builder /app/build ./build
COPY --from=node-builder /app/node_modules ./node_modules

# Supervisor config to run both processes
COPY deploy/supervisord.conf /etc/supervisord.conf

EXPOSE 3100

CMD ["supervisord", "-c", "/etc/supervisord.conf"]
