#!/bin/bash
# When the ledger has given its rows new numbers: renumber the app's lines, bring in rows that are new, then sync and check.
# Needs expense_history.prev.json beside the ledger file, and the app in step with it. Usage: rekey.sh <label>
cd "$(dirname "$0")" || exit 1
NAS="/Volumes/home/91 Projects/personal-finance/finance/export"
SRC="${LEDGER_DIR:-$NAS}"
SNAP="$(mktemp -d)"; trap 'rm -rf "$SNAP" "$1-map.json" "$1-full.json" live.json' EXIT
cp "$SRC"/expense_history.json "$SRC"/expense_history.prev.json "$SNAP"/ || exit 1
curl -s --compressed -H "x-export-key: $(cat ~/.config/finance-export.key)" https://finance.nobodystack.com/api/export -o live.json
# The app must hold exactly what the earlier file says, or the old numbers would not mean what the map takes them to mean.
node ../server/ledger-check.js "$SNAP/expense_history.prev.json" live.json > /dev/null || { echo "The app is not in step with the earlier ledger file. Nothing was changed."; exit 1; }
python3 -I rekey.py "$SNAP" "$1-map.json" "$1-full.json" || exit 1
H=ubuntu@40.233.96.77
scp -q -i ~/.ssh/oracle_vm "$1-map.json" "$1-full.json" $H:stack/ || exit 1
ssh -i ~/.ssh/oracle_vm $H "bash ~/stack/apply_remote.sh $1-map.json $1-map --rekey && bash ~/stack/apply_remote.sh $1-full.json $1-full" 2>&1 | sed 's/"kinds":{[^}]*},//' | cut -c1-330
[ "${PIPESTATUS[0]}" = "0" ] || { echo "Stopped: the renumbering did not go through."; exit 1; }
LEDGER_DIR="$SNAP" bash sync.sh "$1"
