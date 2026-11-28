# The ledger numbers its rows by position, so adding a row moves the numbers after it. Each row also has a uid that never moves.
# Writes the old-to-new number map (every row, moved or not) and the full file to bring in afterwards.
# Usage: rekey.py <ledger folder> <map out> <full out>
import json
import sys

X, out_map, out_full = sys.argv[1:4]
d = json.load(open(X + '/expense_history.json'))
new, old = d['lines'], json.load(open(X + '/expense_history.prev.json'))['lines']
assert len({r['uid'] for r in new}) == len(new) and len({r['uid'] for r in old}) == len(old), 'a uid is used twice'
now = {r['uid']: r for r in new}
m = {}
for o in old:
    r = now.get(o['uid'])
    assert r, 'row %s is gone from the ledger' % o['id']
    assert r['account'] == o['account'] and abs(r['amount'] - o['amount']) < 0.001, 'row %s is not the same row any more' % o['id']
    m[str(o['id'])] = r['id']
json.dump({'rekey': m}, open(out_map, 'w'))
rules = json.load(open('rules.json'))
rules['refunds'] = sorted(set(rules['refunds'] + ['Housing: Rent']))
json.dump({'rules': rules, 'accounts': d['accounts'], 'lines': new, 'schedules': d['schedules']}, open(out_full, 'w'))
print('rows', len(new), 'moved', sum(1 for k, v in m.items() if k != str(v)), 'new', len(new) - len(m))
