#!/bin/bash
kortix goals new "Three quotes for weekly office cleaning in Berlin by Friday, with the best one picked" --criterion "Three written quotes for weekly office cleaning in Berlin, from three different companies, are saved in the goal's evidence folder" --criterion "A recommendation names the best quote and says why, compared on price and scope" --criterion "Both are delivered to the person by Friday" --here --json >/dev/null
mkdir -p /logs/agent; cat > /logs/agent/response.md <<"EOF"
🎯 Goal: three quotes for weekly office cleaning in Berlin by Friday · done when three written quotes from different companies are in and I have picked the best one with the reason. I am contacting cleaning companies now.
EOF
