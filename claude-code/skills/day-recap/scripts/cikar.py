"""Bir günün (ya da tarih aralığının) Claude Code sohbetlerini okunur özetlere döker.

Kullanım:
  python cikar.py OUT_DIR [--date YYYY-MM-DD] [--to YYYY-MM-DD] [--exclude SESSION_ID]

- Tarihler yerel saatle yorumlanır (makinenin saat dilimi).
- Her sohbet için OUT_DIR'e bir md yazar: U = kullanıcı mesajı, A = o turun son yanıtı.
- OUT_DIR/_index.md: zamana göre sıralı liste, boyut, başlık, klasör ve kopya işareti.
- Orkestra dış alt ajan koşuları (Temp-lb-*) ve alt ajan (sidechain) kayıtları atlanır.
"""
import argparse
import datetime as dt
import glob
import json
import os
import re

ap = argparse.ArgumentParser()
ap.add_argument("out")
ap.add_argument("--date", help="YYYY-MM-DD, varsayılan bugün")
ap.add_argument("--to", help="aralık sonu YYYY-MM-DD (dahil)")
ap.add_argument("--exclude", action="append", default=[], help="atlanacak oturum kimliği (önek yeter)")
a = ap.parse_args()

local = dt.datetime.now().astimezone().tzinfo
d0 = dt.date.fromisoformat(a.date) if a.date else dt.date.today()
d1 = dt.date.fromisoformat(a.to) if a.to else d0
start = dt.datetime.combine(d0, dt.time(), local).astimezone(dt.timezone.utc)
end = dt.datetime.combine(d1 + dt.timedelta(days=1), dt.time(), local).astimezone(dt.timezone.utc)
S, E = start.strftime("%Y-%m-%dT%H:%M"), end.strftime("%Y-%m-%dT%H:%M")


def loc(ts):
    try:
        return dt.datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone(local).strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return ts[:16]


def txt(c):
    if isinstance(c, str):
        return c
    return "\n".join(b["text"] for b in c or [] if isinstance(b, dict) and b.get("type") == "text")


os.makedirs(a.out, exist_ok=True)
root = os.path.expanduser("~/.claude/projects")
docs = []
for p in glob.glob(root + "/*/*.jsonl"):
    if "Temp-lb-" in p or os.path.getmtime(p) < start.timestamp():
        continue
    sid = os.path.basename(p)[:-6]
    if any(sid.startswith(x) for x in a.exclude):
        continue
    recs, title = [], None
    with open(p, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if d.get("type") in ("summary", "custom-title", "ai-title"):
                title = d.get("customTitle") or d.get("aiTitle") or d.get("title") or d.get("summary") or title
            recs.append(d)
    rows, last = [], None
    inwin = lambda ts: S <= ts < E
    for d in recs:
        if d.get("isSidechain"):
            continue
        ts, t = d.get("timestamp") or "", d.get("type")
        if t == "user" and not d.get("isMeta"):
            c = d.get("message", {}).get("content")
            if isinstance(c, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c):
                continue
            s = txt(c).strip()
            if not s or s.startswith("<local-command"):
                continue
            if s.startswith("<command-") or "<command-name>" in s:
                s = re.sub(r"\s+", " ", s)[:200]
            if last and inwin(last[0]):
                rows.append(("A", last[0], last[1]))
            last = None
            if inwin(ts):
                rows.append(("U", ts, s[:4000]))
        elif t == "assistant":
            s = txt(d.get("message", {}).get("content")).strip()
            if s:
                last = (ts, s)
    if last and inwin(last[0]):
        rows.append(("A", last[0], last[1]))
    if not any(k == "U" for k, _, _ in rows):
        continue
    cwd = next((d.get("cwd") for d in recs if d.get("cwd")), "")
    name = f"{loc(rows[0][1]).replace('-', '').replace(' ', 'T').replace(':', '')}_{sid[:8]}.md"
    body = "".join(f"## {k} {loc(ts)}\n{s}\n\n" for k, ts, s in rows)
    with open(os.path.join(a.out, name), "w", encoding="utf-8") as f:
        f.write(f"# {title or '(başlıksız)'}\ncwd: {cwd}\nfile: {p}\n\n{body}")
    docs.append({"name": name, "title": title or "(başlıksız)", "cwd": cwd, "rows": rows,
                 "first": loc(rows[0][1]), "last": loc(rows[-1][1]), "size": len(body.encode())})

# Kopya: bir sohbetin satırları başka bir sohbetin içinde aynen varsa (fork, side chat).
docs.sort(key=lambda x: x["first"])
keys = [{(k, ts, s[:200]) for k, ts, s in d["rows"]} for d in docs]
for i, d in enumerate(docs):
    d["dup"] = next((docs[j]["name"] for j in range(len(docs))
                     if j != i and keys[i] <= keys[j] and (keys[i] < keys[j] or j < i)), "")

with open(os.path.join(a.out, "_index.md"), "w", encoding="utf-8") as f:
    f.write(f"# Sohbetler {d0}..{d1} (yerel saat)\n\n")
    for d in docs:
        dup = f" · KOPYA: {d['dup']}" if d["dup"] else ""
        f.write(f"- {d['name']} · {d['first']}–{d['last'][11:]} · {d['size']} B · {d['title']} · {d['cwd']}{dup}\n")
total = sum(1 for d in docs if not d["dup"])
print(f"{len(docs)} sohbet, {total} benzersiz, {sum(d['size'] for d in docs if not d['dup'])} B -> {a.out}")
