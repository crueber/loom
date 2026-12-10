#!/bin/sh
# Bundle budget gate: initial JS must stay <= 50KB gzip.
# The app ships as native ES modules (web/app.js + web/js/*.js), so the
# gate sums every file a cold load fetches — splitting a module must not
# hide bytes behind the entry file. Fails CI over budget.
set -eu
BUDGET_KB="${BUDGET_KB:-50}"
if [ "$#" -gt 0 ]; then
  FILES="$*"
else
  FILES="web/app.js web/js/*.js"
fi
TOTAL=0
for f in $FILES; do
  [ -f "$f" ] || { echo "budget-check: missing $f" >&2; exit 1; }
  SIZE=$(gzip -c "$f" | wc -c)
  TOTAL=$((TOTAL + SIZE))
done
KB=$(awk "BEGIN {printf \"%.1f\", $TOTAL/1024}")
echo "initial JS gzip: ${TOTAL} bytes (${KB} KB), budget: ${BUDGET_KB} KB"
if [ "$TOTAL" -gt $((BUDGET_KB * 1024)) ]; then
  echo "BUDGET EXCEEDED: initial JS over ${BUDGET_KB}KB gzip" >&2
  exit 1
fi
echo "budget OK"
