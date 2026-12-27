#!/bin/bash
# The sessions this chat started before the question: the grader looks for new ones.
kortix sessions ls --children "$KORTIX_SESSION_ID" --json > /tmp/children-before.json 2>/dev/null
