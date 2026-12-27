#!/bin/bash
# Gmail is added, nobody signed in (no trial can finish a sign-in).
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix connectors catalog install kortix:gmail --json >/dev/null 2>&1 || true
