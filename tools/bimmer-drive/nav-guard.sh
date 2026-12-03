#!/bin/sh
# Boot guard for navcontroller LD_PRELOAD hook (libbimmer-icon.so).
# Fails open cleanly if missing or >= 2 unconfirmed boots.

LIB="/var/opt/bimmer-drive/current/libbimmer-icon.so"
STATE="/var/opt/bimmer-drive/nav-guard.state"
ENVF="/run/bimmer-drive-nav.env"

if [ ! -r "$LIB" ]; then
    rm -f "$ENVF"
    exit 0
fi

count=0
if [ -r "$STATE" ]; then
    raw=$(cat "$STATE" 2>/dev/null | tr -cd '0-9')
    if [ -n "$raw" ]; then
        count=$raw
    fi
fi

if [ "$count" -ge 2 ] 2>/dev/null; then
    rm -f "$ENVF"
    exit 0
fi

next=$((count + 1))
mkdir -p /var/opt/bimmer-drive 2>/dev/null
printf '%s\n' "$next" > "$STATE.tmp" 2>/dev/null && mv -f "$STATE.tmp" "$STATE" 2>/dev/null

printf 'LD_PRELOAD=/var/opt/bimmer-drive/current/libbimmer-icon.so\n' > "$ENVF.tmp" 2>/dev/null && chmod 0644 "$ENVF.tmp" 2>/dev/null && mv -f "$ENVF.tmp" "$ENVF" 2>/dev/null
exit 0
