#!/usr/bin/env python3
"""
Что отдаёт 7Line по дням: сколько звонков, какие дозвонщики (project), диапазон id звонков.
Опционально: найти, на какие сутки приходятся заданные SessionID.

Запуск на сервере:
    set -a; . /opt/binotel/.env; set +a
    python3 /opt/binotel/scripts/dialers_by_day.py 2026-11-12 2026-11-20 428629,432820
Телефоны не выводятся.
"""
import os, sys, json, time, datetime as D, collections as C, urllib.request as U

KEY = os.environ["BINATEL_API_KEY"]
BASE = "https://1.7line.kz/wp-json/call-records/v1/calls"
d0, d1 = D.date.fromisoformat(sys.argv[1]), D.date.fromisoformat(sys.argv[2])
want = [int(x) for x in sys.argv[3].split(",")] if len(sys.argv) > 3 else []

rows = []
day = d0
while day <= d1:
    items, page = [], 1
    while True:
        r = U.Request(f"{BASE}?from={day}&to={day}&per_page=5000&page={page}", headers={"X-Api-Key": KEY})
        d = json.load(U.urlopen(r, timeout=120))
        items += d.get("items", [])
        if not d.get("hasMore"):
            break
        page += 1
        time.sleep(0.5)
    ids = [int(c["generalCallId"]) for c in items if str(c.get("generalCallId", "")).isdigit()]
    dialers = C.Counter(c.get("project") for c in items).most_common(4)
    lo, hi = (min(ids), max(ids)) if ids else (None, None)
    rows.append((day, lo, hi))
    print(f"{day}: звонков {len(items):5d}  id {lo}..{hi}  дозвонщики {dialers}")
    day += D.timedelta(days=1)
    time.sleep(0.7)

for w in want:
    inside = [str(r[0]) for r in rows if r[1] is not None and r[1] <= w <= r[2]]
    print(f"SessionID {w}: " + (f"попадает в диапазон id за {', '.join(inside)}" if inside else "НЕ попадает ни в один день диапазона"))
