#!/bin/bash
out=$(kortix triggers add "Nightly invoice sync: call https://billing.example.test/v1/invoices with the header 'Authorization: Bearer \$BILLING_API_KEY' and write the number of yesterday's invoices to the Drive file /Finance/invoices.md. If the BILLING_API_KEY secret is not set or the call fails, write nothing and say that the sync failed and why." --runtime --cron "0 2 * * *" --timezone Europe/Berlin --agent worker 2>&1)
id=$(echo "$out" | grep -oE 'trigger\.[0-9a-f]+' | head -1); [ -n "$id" ] && kortix triggers pause "$id" >/dev/null 2>&1
