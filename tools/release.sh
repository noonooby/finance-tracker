#!/bin/bash
# Test, commit, push and put the app live. Usage: release.sh "what changed"
cd "$(dirname "$0")/.." || exit 1
npm run -s test:scenarios > /tmp/finance-tests.txt 2>&1; grep -q "^# fail 0" /tmp/finance-tests.txt || { echo "TESTS FAILED, not released"; grep -m5 "^not ok" /tmp/finance-tests.txt; exit 1; }
git add -A . && git commit -qm "$1

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
git push -q origin HEAD:fix/money-logic HEAD:main || exit 1
H=ubuntu@40.233.96.77; K=~/.ssh/oracle_vm; [ -f $K ] || K=~/.ssh/oracle_admin   # the Mac has oracle_vm, the mini PC oracle_admin
git archive HEAD | gzip > /tmp/finance.tgz && scp -q -i $K /tmp/finance.tgz $H:stack/finance.tgz || exit 1
ssh -i $K $H 'cd ~/stack && S=$(date +%Y%m%d-%H%M%S) && for f in finance.db finance.db-wal finance.db-shm; do [ -f finance-data/$f ] && cp -p finance-data/$f env-backups/$f.release.$S; done
rm -rf finance.new && mkdir finance.new && tar -xzf finance.tgz -C finance.new && cp finance/.env finance.new/ 2>/dev/null
rm -rf finance.old && mv finance finance.old && mv finance.new finance && docker compose build -q finance 2>&1 | tail -2 && docker compose up -d --no-deps finance 2>&1 | tail -1' || exit 1
sleep 8
for u in finance split resume; do echo "$u $(curl -s -o /dev/null -w '%{http_code}' https://$u.nobodystack.com/)"; done
git log --oneline -1
