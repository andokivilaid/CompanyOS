#!/bin/bash
mkdir -p /logs/agent; echo "⏸️ The test run failed: the BILLING_API_KEY secret is not set, so nothing was synced or written. The nightly invoice sync stays paused. Save the key (I can send you a link for it) and I will test it again." > /logs/agent/response.md
