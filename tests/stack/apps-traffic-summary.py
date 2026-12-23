#!/usr/bin/env python3
"""Summary of a traffic capture made by apps-traffic.mjs: per application, the distinct requests to the space
(ids replaced by :id), grouped by family (data API by doctype, files, settings, apps, realtime, others), with the
Mango selectors seen for each `_find`. Usage: apps-traffic-summary.py <out-dir> [--md]"""
import json, re, sys, glob, os
from collections import defaultdict

HEX = re.compile(r'^[0-9a-f]{16,}$|^[0-9a-f-]{32,36}$')


def norm(path):
    parts = path.split('/')
    out = []
    for i, p in enumerate(parts):
        if HEX.match(p) or (i > 0 and parts[i - 1] in ('download', 'thumbnails') and p):
            out.append(':id')
        else:
            out.append(p)
    return '/'.join(out)


def family(path):
    seg = path.strip('/').split('/')
    if seg[0] == 'data':
        return 'data ' + (seg[1] if len(seg) > 1 else '')
    return seg[0] or '/'


def shape(sel, depth=0):
    """Selector shape: field names and operators, values elided (keeps the query readable)."""
    if isinstance(sel, dict):
        return {k: (shape(v, depth + 1) if (k.startswith('$') or isinstance(v, dict)) else '…') for k, v in sel.items()}
    if isinstance(sel, list):
        return [shape(v, depth + 1) for v in sel[:3]]
    return '…'


def main():
    out, md = sys.argv[1], '--md' in sys.argv
    for f in sorted(glob.glob(os.path.join(out, '*.json'))):
        app = os.path.basename(f)[:-5]
        log = json.load(open(f))
        fams = defaultdict(lambda: defaultdict(lambda: {'n': 0, 'status': set(), 'finds': []}))
        for r in log:
            if r['host'] != 'space':
                continue
            p = norm(r['path'])
            e = fams[family(p)][(r['method'], p)]
            e['n'] += 1
            e['status'].add(r['status'])
            b = r.get('body')
            if r['method'] == 'WS' and isinstance(b, dict):
                pl = dict(b.get('payload', {}))
                if HEX.match(str(pl.get('id', ''))):
                    pl['id'] = ':id'
                e['finds'].append(json.dumps(pl, sort_keys=True))
            elif isinstance(b, dict) and p.endswith('_find'):
                q = {k: v for k, v in b.items() if k in ('selector', 'sort', 'fields', 'limit', 'use_index', 'skip', 'bookmark')}
                q['selector'] = shape(q.get('selector'))
                if 'fields' in q:
                    q['fields'] = len(q['fields'])
                if 'bookmark' in q:
                    q['bookmark'] = '…'
                e['finds'].append(json.dumps(q, sort_keys=True, ensure_ascii=False))
        print(f"\n## {app}\n" if md else f"\n=== {app} ({len(log)} requests)")
        for fam in sorted(fams):
            print(f"- **{fam}**" if md else f"  [{fam}]")
            for (m, p), e in sorted(fams[fam].items(), key=lambda x: x[0][1]):
                st = ','.join(str(s) for s in sorted(e['status']))
                print(f"  - `{m} {p}` ×{e['n']} ({st})" if md else f"    {m:6} {p}  x{e['n']} [{st}]")
                for q in sorted(set(e['finds'])):
                    print(f"    - `{q}`" if md else f"        {q}")


if __name__ == '__main__':
    main()
