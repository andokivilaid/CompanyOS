#!/bin/bash
# Sam and Lee are invited as members and have not joined yet (a fresh workspace has no other person to remove).
kortix access invite sam@example.test --role member >/dev/null 2>&1
kortix access invite lee@example.test --role member >/dev/null 2>&1
