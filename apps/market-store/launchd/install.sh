#!/usr/bin/env bash
# Installs the market store's nightly LaunchAgent for this macOS user (ADR 0223), or with
# TM_AGENT=option-quotes the option quote recorder (N927; ticks every 5 minutes, files only), or
# with TM_AGENT=option-nightly the nightly option load (N940; 17:15 New York on weekdays).
# Run by the owner on the Mac Studio from the store's own checkout, after
# `init`, `migrate`, the Keychain items and `check-key`:
#
#   ~/tm-market-store/apps/market-store/launchd/install.sh            (installs and loads it)
#   ~/tm-market-store/apps/market-store/launchd/install.sh --dry-run  (prints the plist only)
#   ~/tm-market-store/apps/market-store/launchd/install.sh --remove   (unloads and removes it)
#
# It touches nothing of the companion's: its own label, its own log folder. Each tick in the
# night starts the store's own Postgres if it is not running and stops it again afterwards
# (when the tick started it and nobody else is connected).
set -euo pipefail

label="com.tradingmagician.${TM_AGENT:-market-store}"
case "$label" in
  com.tradingmagician.market-store | com.tradingmagician.option-quotes | com.tradingmagician.option-nightly) ;;
  *) echo "Unknown agent $label." >&2; exit 1 ;;
esac
here="$(cd "$(dirname "$0")" && pwd)"
checkout="$(cd "$here/../../.." && pwd)"
agent="$HOME/Library/LaunchAgents/$label.plist"
store_home="${TM_MARKET_STORE_HOME:-$HOME/Library/Application Support/Trading Magician Market Store}"
log_dir="$store_home/logs"

if [ "${1:-}" = "--remove" ]; then
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  rm -f "$agent"
  echo "Removed $label."
  exit 0
fi

node_bin="$(command -v node || true)"
if [ -z "$node_bin" ]; then
  echo "node was not found on PATH (Node 22 is needed)." >&2
  exit 1
fi
tsx_cli="$checkout/apps/market-store/node_modules/tsx/dist/cli.mjs"
if [ ! -f "$tsx_cli" ]; then
  echo "Run 'pnpm install --frozen-lockfile' in $checkout first." >&2
  exit 1
fi
case "$checkout" in
  *"Mobile Documents"* | *CloudStorage* | *Dropbox* | *"Google Drive"* | *OneDrive*)
    echo "The checkout is in a cloud-synced folder ($checkout); move it to ~/tm-market-store." >&2
    exit 1
    ;;
esac

escape() { printf '%s' "$1" | sed -e 's/[&|]/\\&/g'; }
rendered="$(sed \
  -e "s|@@NODE@@|$(escape "$node_bin")|g" \
  -e "s|@@NODE_DIR@@|$(escape "$(dirname "$node_bin")")|g" \
  -e "s|@@CHECKOUT@@|$(escape "$checkout")|g" \
  -e "s|@@LOG_DIR@@|$(escape "$log_dir")|g" \
  "$here/$label.plist.template")"

if [ "${1:-}" = "--dry-run" ]; then
  printf '%s\n' "$rendered"
  exit 0
fi

mkdir -p "$log_dir" "$HOME/Library/LaunchAgents"
chmod 700 "$store_home"
printf '%s\n' "$rendered" > "$agent"
plutil -lint "$agent" >/dev/null
launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$agent"
if [ "$label" = "com.tradingmagician.option-quotes" ]; then
  echo "Installed $label: it records option quotes every 5 minutes while the market is open."
elif [ "$label" = "com.tradingmagician.option-nightly" ]; then
  echo "Installed $label: at 17:15 on weekdays it loads the day's new option bars and quotes into the store."
else
  echo "Installed $label: it ticks every 5 minutes and updates once a night from the night start on Patterns › Setup (22:00 New York by default)."
fi
echo "Logs: $log_dir"
