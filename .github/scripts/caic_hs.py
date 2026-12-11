"""Read total snow depth (HS) out of CAIC field-report text.

CAIC reports have no snow-depth field: observers write it in their notes, e.g.
"HS 40-50cm" or "an HS of 82". Shared by fetch_avi_data.py (the reports table)
and estimate_snow_depth.py (the model check). Standard library only.
"""
import html
import re

HS_PATTERN = re.compile(
    r"\bHS\b(?:\s+of)?\s*[:=~]?\s*(?:about|approx\.?|approximately)?\s*"
    r"(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?\s*(cm\b|m\b|inches\b|\"|”)?", re.I)
# bare "in" after a number is too often the word, so cm is assumed unless it says " or inches


def report_text(rep):
    """All free text in a CAIC report that might mention HS, as plain text."""
    texts = [rep.get("description"), (rep.get("snowpack_detail") or {}).get("description")]
    texts += [(o.get("snowpack_detail") or {}).get("description") for o in rep.get("snowpack_observations") or []]
    return html.unescape(re.sub(r"<[^>]+>", " ", " ".join(t for t in texts if t)))


def hs_readings(text):
    """Every distinct HS in the text: [{"text", "lo_in", "hi_in"}], in order of appearance."""
    out, seen = [], set()
    for m in HS_PATTERN.finditer(text):
        key = m.group(0).strip()
        if key in seen:
            continue
        seen.add(key)
        lo = float(m.group(1)); hi = float(m.group(2) or lo)
        unit = (m.group(3) or "cm").lower()
        to_in = {"cm": 1 / 2.54, "m": 100 / 2.54}.get(unit, 1.0)
        out.append({"text": key, "lo_in": round(lo * to_in, 1), "hi_in": round(hi * to_in, 1)})
    return out
