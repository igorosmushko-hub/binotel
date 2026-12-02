#!/usr/bin/env python3
"""
Диагностика: где в данных звонков 7Line лежит SessionID анкеты.
Запуск на сервере (после того как /tmp/forms.json выгружен через /api/forms):
    set -a; . /opt/binotel/.env; set +a
    python3 /opt/binotel/scripts/inspect_session.py
Телефоны в выводе маскируются.
"""
import json, os, re, urllib.request, datetime as D

KEY = os.environ["BINATEL_API_KEY"]
BASE = "https://1.7line.kz/wp-json/call-records/v1/calls"
forms = json.load(open("/tmp/forms.json"))

def mask(k, v):
    if isinstance(v, str) and re.search(r"phone|dial|number|msisdn|anis|caller|callee", k, re.I):
        return re.sub(r"\d", "9", v)
    return v

def calls_for(day):
    prev = (D.date.fromisoformat(day) - D.timedelta(days=1)).isoformat()
    url = f"{BASE}?from={prev}&to={day}&per_page=5000&page=1"
    req = urllib.request.Request(url, headers={"X-Api-Key": KEY})
    return json.load(urllib.request.urlopen(req, timeout=120)).get("items", [])

def walk(o, path=""):
    if isinstance(o, dict):
        for k, v in o.items():
            yield from walk(v, f"{path}.{k}" if path else k)
    elif isinstance(o, list):
        for i, v in enumerate(o):
            yield from walk(v, f"{path}[{i}]")
    else:
        yield path, o

cands = [f for f in forms if str(f.get("sessionId", "")).isdigit() and f.get("callId")][:3]
if not cands:
    print("нет анкет с числовым sessionId и найденным звонком"); raise SystemExit

for f in cands:
    sid = str(f["sessionId"])
    items = calls_for(f["formCreatedAt"][:10])
    print("=" * 60)
    print(f"анкета №{f['formNumber']}  sessionId={sid}  создана {f['formCreatedAt']}  найденный звонок {f['callId']}")
    print(f"звонков за эти сутки: {len(items)}")
    hits = []
    for c in items:
        for path, val in walk(c):
            if sid in str(val):
                hits.append((c.get("callId"), path))
    print("поля звонков, где встречается sessionId:", hits[:5] or "НЕТ (нигде)")
    mine = [c for c in items if str(c.get("callId")) == str(f["callId"])]
    if mine:
        print("поля найденного по телефону звонка:")
        for path, val in walk(mine[0]):
            print(f"   {path} = {mask(path.split('.')[-1], val)}")
