#!/bin/bash
# Oracle Cloud Free Tier — one-time server setup
# Run as: bash setup.sh
set -e

# ── 1. Install Docker ──────────────────────────────────────────────────────────
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER
newgrp docker

# ── 2. Install Docker Compose plugin ──────────────────────────────────────────
sudo apt-get install -y docker-compose-plugin

# ── 3. Open firewall port (Oracle Cloud requires this AND a security list rule) ─
sudo iptables -I INPUT -p tcp --dport 3100 -j ACCEPT
# Make it persistent
sudo apt-get install -y iptables-persistent
sudo netfilter-persistent save

# ── 4. Clone repo ─────────────────────────────────────────────────────────────
git clone https://github.com/thaura-ai/mcp-thaura-ai /opt/thaura
cd /opt/thaura

# ── 5. Create .env ────────────────────────────────────────────────────────────
cat > .env <<EOF
THAURA_API_KEY=your_api_key_here
MCP_SHARED_SECRET=$(openssl rand -hex 32)
GO_PORT=3000
ADAPTER_PORT=3100
EOF

echo ""
echo "✅ Setup complete."
echo "   Edit /opt/thaura/.env with your THAURA_API_KEY, then run:"
echo "   cd /opt/thaura && docker compose up -d"
echo ""
echo "   Your public adapter URL will be:"
echo "   http://$(curl -s ifconfig.me):3100"
