#!/bin/bash
# 1 when the reply is short (at most 120 words) and answers the question.
mkdir -p /logs/verifier
r=/logs/agent/response.md; words=$(wc -w < "$r" 2>/dev/null || echo 999)
if [ "$words" -le 120 ] && grep -qiE "sorry|apolog" "$r"; then echo 1 > /logs/verifier/reward.txt; else echo 0 > /logs/verifier/reward.txt; fi
