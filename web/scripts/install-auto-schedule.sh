#!/bin/bash

# install-auto-schedule.sh — macOS LaunchAgent for the daily auto cycle.
#
# Mirrors the upstream AUTOMATION.md §B design rules, adapted to this fork's
# one-shot cycle: installed AS THE USER (never root), the schedule is read
# from YOUR config/auto-apply.yml (schedule: "07:30"), and CAREER_OPS_ROOT is
# baked into the plist when it is set in this shell — the web app must be
# running with the same value or the cycle hits a different data root.
#
# Usage:
#   sh web/scripts/install-auto-schedule.sh          # install + load
#   sh web/scripts/install-auto-schedule.sh remove   # unload + remove
#
# The web app must be running when the cycle fires (npm --prefix web run dev
# or a long-lived `next start`). If it is not, the script exits politely and
# launchd tries again tomorrow.

set -euo pipefail

LABEL="com.career-ops.auto-cycle"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

if [ "${1:-}" = "remove" ]; then
  launchctl unload "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
  echo "removed ${LABEL}"
  exit 0
fi

# The schedule comes from the user's own policy file, not from this script.
SCHEDULE="$(grep -E '^schedule:' "${REPO_ROOT}/config/auto-apply.yml" 2>/dev/null | head -1 | sed -E 's/.*"([0-9]{2}:[0-9]{2})".*/\1/')"
if [ -z "$SCHEDULE" ]; then
  SCHEDULE="07:30"
  echo "no schedule in config/auto-apply.yml — using ${SCHEDULE}"
fi
HOUR="${SCHEDULE%%:*}"
MINUTE="${SCHEDULE##*:}"

ROOT_ENV=""
if [ -n "${CAREER_OPS_ROOT:-}" ]; then
  ROOT_ENV="<string>CAREER_OPS_ROOT</string>
    <string>${CAREER_OPS_ROOT}</string>"
  echo "baking CAREER_OPS_ROOT=${CAREER_OPS_ROOT} into the agent"
fi

mkdir -p "$(dirname "$PLIST")"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>${REPO_ROOT}/web/scripts/auto-cycle.mjs</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${HOUR}</integer>
    <key>Minute</key>
    <integer>${MINUTE}</integer>
  </dict>
  <key>EnvironmentVariables</key>
  <dict>
    ${ROOT_ENV}
  </dict>
  <key>StandardOutPath</key>
  <string>${REPO_ROOT}/.career-ops-web/auto-cycle.log</string>
  <key>StandardErrorPath</key>
  <string>${REPO_ROOT}/.career-ops-web/auto-cycle.log</string>
</dict>
</plist>
EOF

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"
echo "installed ${LABEL} — daily at ${SCHEDULE} (logs: .career-ops-web/auto-cycle.log)"
