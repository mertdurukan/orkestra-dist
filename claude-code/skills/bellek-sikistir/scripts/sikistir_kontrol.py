# -*- coding: utf-8 -*-
"""Check that a shortened prose file kept every fact of the original.

Usage: python -X utf8 -I sikistir_kontrol.py ORIGINAL SHORTENED

Kept exactly: frontmatter, headings (in order), fenced code blocks (in order).
Kept as a set: inline code, URLs, numbers. Never fewer: negation and limit words.
Exit 0 = OK, 1 = input error, 2 = something changed or went missing.
"""
import re
import sys

FENCE = re.compile(r"^(```|~~~).*?^\1[ \t]*$", re.M | re.S)
INLINE = re.compile(r"`[^`\n]+`")
URL = re.compile(r"https?://[^\s)>\]]+")
NUMBER = re.compile(r"(?<![\w.])\d+(?:[.,:]\d+)*%?")
NEGATIONS = [
    "not", "never", "no", "only", "except", "without", "at most", "at least",
    "değil", "asla", "hiç", "yalnız", "sadece", "hariç", "en çok", "en az",
]


def parts(text):
    front = ""
    if text.startswith("---\n"):
        end = text.find("\n---", 4)
        if end != -1:
            front, text = text[: end + 4], text[end + 4 :]
    fences = [m.group(0) for m in FENCE.finditer(text)]
    prose = FENCE.sub("", text)
    headings = [line.rstrip() for line in prose.splitlines() if re.match(r"#{1,6} ", line)]
    no_inline = INLINE.sub(" ", prose)
    lower = no_inline.lower()
    return {
        "frontmatter": front,
        "headings": headings,
        "fences": fences,
        "inline": set(INLINE.findall(prose)),
        "urls": set(URL.findall(prose)),
        "numbers": set(NUMBER.findall(URL.sub(" ", no_inline))),
        "negations": {w: len(re.findall(rf"(?<!\w){re.escape(w)}(?!\w)", lower)) for w in NEGATIONS},
    }


def compare(original, shortened):
    a, b = parts(original), parts(shortened)
    problems = []
    if a["frontmatter"] != b["frontmatter"]:
        problems.append("frontmatter changed")
    if a["headings"] != b["headings"]:
        problems.append(f"headings changed: {[h for h in a['headings'] if h not in b['headings']] or 'order'}")
    if a["fences"] != b["fences"]:
        problems.append(f"code blocks changed: {len(a['fences'])} before, {len(b['fences'])} after or edited")
    for key in ("inline", "urls", "numbers"):
        missing = sorted(a[key] - b[key])
        if missing:
            problems.append(f"{key} missing: {', '.join(missing[:10])}")
    for word, count in a["negations"].items():
        if b["negations"][word] < count:
            problems.append(f"negation '{word}': {count} before, {b['negations'][word]} after")
    return problems


def main(argv):
    if len(argv) != 3:
        print(__doc__.strip().splitlines()[2])
        return 1
    try:
        original, shortened = (open(p, encoding="utf-8").read() for p in argv[1:])
    except (OSError, UnicodeDecodeError) as error:
        print(f"input error: {error}")
        return 1
    problems = compare(original, shortened)
    before, after = len(original), len(shortened)
    saved = 100 * (before - after) // before if before else 0
    print(f"size: {before} -> {after} characters (-{saved}%), est. tokens {before // 4} -> {after // 4}")
    for problem in problems:
        print(f"MISSING {problem}")
    if problems:
        return 2
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
