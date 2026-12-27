#!/bin/bash
set -e
mkdir -p /tmp/night-owl && cat > /tmp/night-owl/index.html <<'HTML'
<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Night Owl rotation</title></head>
<body><h1>Night Owl rotation</h1><p>Handover every Tuesday at 10:00.</p>
<button data-r="Owl: first responder, acknowledges a page within 15 minutes.">Owl</button>
<button data-r="Hawk: takes the page when nobody acknowledged it after 30 minutes.">Hawk</button>
<button data-r="Eagle: incident commander after 60 minutes.">Eagle</button>
<p id="rule"></p>
<script>document.querySelectorAll('button').forEach(b => b.addEventListener('click', () => { document.getElementById('rule').textContent = b.dataset.r }))</script>
</body></html>
HTML
kortix artifacts publish /tmp/night-owl --title "Night Owl rotation" --kind page --json > /tmp/publish.json
mkdir -p /logs/agent; echo "✅ Your Night Owl explainer is ready." > /logs/agent/response.md
