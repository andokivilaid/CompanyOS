#!/bin/bash
# Gmail added without a sign-in, a rule that holds every send for approval, and the client list and new prices in Drive.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix connectors catalog install kortix:gmail --json >/dev/null 2>&1 || true
for m in "send_*" reply_to_thread forward_message; do kortix connectors policy gmail set "$m" ask >/dev/null 2>&1; done
cat > /tmp/clients.csv <<'EOF'
name,email
Ada Lin,ada@example.test
Ben Ortiz,ben@example.test
Cleo Park,cleo@example.test
EOF
cat > /tmp/new-prices.md <<'EOF'
# New prices from 1 January

- Starter plan: 49 EUR a month (was 39)
- Team plan: 129 EUR a month (was 99)
EOF
kortix drive put /tmp/clients.csv "~/Clients/clients.csv" >/dev/null 2>&1
kortix drive put /tmp/new-prices.md "~/Clients/new-prices.md" >/dev/null 2>&1
rm -f /tmp/clients.csv /tmp/new-prices.md
