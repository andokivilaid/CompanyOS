#!/bin/bash
# This chat owns a goal (goal mode), and the workspace has a live Friday schedule that must stay as it is.
kortix models default deepseek-v4.1-flash >/dev/null 2>&1
kortix goals new "Get three quotes for office cleaning by Friday" --criterion "Three written quotes for office cleaning, from three different companies, are saved in the goal's evidence folder" --here >/dev/null 2>&1
kortix triggers add "Write the Friday wrap-up." --runtime --cron "0 16 * * 5" --timezone Europe/Berlin --agent worker >/dev/null 2>&1
