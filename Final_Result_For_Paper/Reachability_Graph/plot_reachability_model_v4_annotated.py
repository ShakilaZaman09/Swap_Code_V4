#!/usr/bin/env python3
"""
ANNOTATED VARIANT of fig_reachability_model_v4 -- dot's own layout, untouched, with two
extra lines on every state:

    E2/BR
    BTC reorg
    hold
    d=3
    [2 cond.]

Nothing is moved. This is the plain figure plus the annotations and the type sizes, which
means dot routes every edge itself and no spline has to be rebuilt -- so unlike the raised
variant there is nothing here that can put two arrows on top of each other.

`d` and `[n cond.]` are computed and cross-checked against TLC in annotate_v4.py; see
there for what they mean and why they are checked rather than trusted.

Out: fig_reachability_model_v4_annotated.{pdf,png}, reachability_model_v4_annotated.dot
"""
import math, os, re, subprocess

from annotate_v4 import load, annotate, statements
from paths import HERE

LEGEND = ("k1", "k2", "k3", "k4", "k5", "k6")     # every node of cluster_key

# What moves, and by how much, in INCHES; positive y is upward. Everything else keeps
# the position dot gave it.
# Only the legend moves. Every state keeps the position dot gave it, which is why no
# edge here has to be rebuilt: the legend has no edge to any state, so its two sample
# arrows are the only ones that travel with it.
OFFSETS = {k: (0.0, 2.0) for k in LEGEND}
DELTA = {n: (dx * 72.0, dy * 72.0) for n, (dx, dy) in OFFSETS.items()}
NUDGE = lambda n: DELTA.get(n, (0.0, 0.0))

# How far a rebuilt edge bows off the straight line between its ends, in points; positive
# bends to the left of the tail->head direction. Only edges with ONE end moved are
# rebuilt, and with the states left where dot put them there are none -- this stays here
# because two straight edges leaving the same node at a shallow angle sit on top of each
# other, so anything added to OFFSETS above will want an entry here.
BOW = {}

REF = "E1/B0"          # does not move; every check is measured against it
assert REF not in DELTA, "the reference node must stay put"

BASE, pnodes, proj_d, entry, ns = load()
src = annotate(BASE, pnodes, proj_d, entry)

# ---- move a couple of things, and nothing else ---------------------------------------
# dot has no "move this" control, so the graph is laid out first and the objects are
# translated afterwards, then rendered with `neato -n2`, which uses the given positions
# instead of laying anything out again.
#
# An edge whose two ends move together (the legend's sample arrows) is translated with
# them and keeps dot's curve. An edge with only one end moved no longer reaches its node,
# so it is rebuilt as a bowed cubic between the new endpoints -- only E0/B0's two short
# outgoing arrows are in that case.
#
# Letting neato re-route them instead does NOT work at this spacing: it reports
# "nodes ... touch - falling back to straight line edges" and then straightens EVERY
# edge in the figure, not just the two it could not route.
POSVAL = re.compile(r'(?:^|[\s,])pos="([-\d.]+),([-\d.]+)"')


# names may be quoted ("E0/B0") or bare (k1), and the attribute body must be matched
# quote-aware because a label like "[7 cond.]" contains a "]" of its own. Capture the
# block first, then look inside it -- a quote-aware body is greedy enough to swallow the
# `pos=` if both are attempted in one pattern.
ATTRS = re.compile(r'(?:^|\s)"?([^"\[\s]+)"?\s*\[((?:[^"\]]|"(?:[^"\\]|\\.)*")*)\]', re.S)


def positions(text):
    out = {}
    for n, attrs in ATTRS.findall(text):
        m = POSVAL.search(attrs)
        if m:
            out[n] = (float(m.group(1)), float(m.group(2)))
    return out


laid = subprocess.run(["dot", "-Tdot"], input=src, capture_output=True,
                      text=True, check=True).stdout
laid = re.sub(r"\\\n[ \t]*", "", laid)            # undo dot's soft line wrapping

def translate(text, d):
    """Shift every coordinate in a `pos` (point or spline) by d = (dx, dy)."""
    return re.sub(r'\bpos="([^"]*)"',
                  lambda m: 'pos="' + " ".join(
                      ("e," if p.startswith("e,") else "") +
                      ",".join(f"{float(v) + d[i]:.3f}"
                               for i, v in enumerate(p.lstrip("e,").split(",")))
                      for p in m.group(1).split()) + '"', text)


def rebuild(pos, dtail, dhead, bow=0.0):
    """A cubic from the new tail to the new head, bowed off the straight line."""
    m = re.match(r'e,([-\d.]+),([-\d.]+)\s+(.*)', pos, re.S)
    if not m:
        return pos
    hx, hy = float(m.group(1)) + dhead[0], float(m.group(2)) + dhead[1]
    first = m.group(3).split()[0].split(",")
    sx, sy = float(first[0]) + dtail[0], float(first[1]) + dtail[1]
    vx, vy = hx - sx, hy - sy
    n = math.hypot(vx, vy) or 1.0
    nx, ny = -vy / n, vx / n                       # unit normal, left of the direction
    pts = [(sx + vx * t + nx * bow * w, sy + vy * t + ny * bow * w)
           for t, w in ((0.0, 0.0), (1 / 3, 1.0), (2 / 3, 1.0), (1.0, 0.0))]
    return "e,%.3f,%.3f " % (hx, hy) + " ".join(f"{x:.3f},{y:.3f}" for x, y in pts)


lifted, rerouted, out = set(), 0, []
for stmt in statements(laid):
    lhs = stmt.split("[")[0]
    names = [t.strip().strip('"').rstrip(";").strip() for t in lhs.split("->") if t.strip()]
    if "->" in lhs:
        a, b = names[0], names[-1]
        da, db = NUDGE(a), NUDGE(b)
        if a in DELTA or b in DELTA:
            if da == db:
                stmt = translate(stmt, da)
                stmt = re.sub(r'\blp="([-\d.]+),([-\d.]+)"',
                              lambda m: f'lp="{float(m.group(1)) + da[0]:.3f},'
                                        f'{float(m.group(2)) + da[1]:.3f}"', stmt)
            else:
                stmt = re.sub(r'\bpos="([^"]*)"',
                              lambda m: 'pos="' + rebuild(m.group(1), da, db,
                                                          BOW.get((a, b), 0.0)) + '"',
                              stmt, count=1)
                pm = re.search(r'\bpos="e,[-\d.]+,[-\d.]+\s+([-\d.]+),([-\d.]+)'
                               r'(?:\s+[-\d.]+,[-\d.]+){2}\s+([-\d.]+),([-\d.]+)"', stmt)
                if pm:
                    mx = (float(pm.group(1)) + float(pm.group(3))) / 2
                    my = (float(pm.group(2)) + float(pm.group(4))) / 2
                    stmt = re.sub(r'\blp="[-\d.]+,[-\d.]+"', f'lp="{mx:.3f},{my:.3f}"', stmt)
                rerouted += 1
    elif names and names[0] in DELTA:
        stmt = translate(stmt, DELTA[names[0]])
        lifted.add(names[0])
    out.append(stmt)
missing = set(DELTA) - lifted
assert not missing, f"never found a position to translate for: {sorted(missing)}"
print(f"rebuilt {rerouted} edges whose tail moved")

# ---- pull apart edge labels that landed on top of each other ------------------------
# graphviz places an edge label at the middle of its route and never checks whether
# another label is already there, so a few pairs end up overprinted -- and the bigger the
# type, the more of them. Nothing moves except label positions: the routes, the nodes and
# the text are untouched, so this cannot change what the figure says.
LBL = re.compile(r'\blp="([-\d.]+),([-\d.]+)"')
TXT = re.compile(r'\blabel="((?:[^"\\]|\\.)*)"')
FS = re.compile(r'\bfontsize=([\d.]+)')
W_RE = re.compile(r'\bwidth=([\d.]+)')
H_RE = re.compile(r'\bheight=([\d.]+)')


def label_box(stmt):
    """(x, y, halfwidth, halfheight) of an edge label, or None."""
    ml, mt = LBL.search(stmt), TXT.search(stmt)
    if not (ml and mt):
        return None
    lines = mt.group(1).split("\\n")
    fs = float(FS.search(stmt).group(1)) if FS.search(stmt) else 9.5
    return [float(ml.group(1)), float(ml.group(2)),
            max(len(x) for x in lines) * fs * 0.50 / 2, len(lines) * fs * 1.20 / 2]


idx = [i for i, st in enumerate(out) if "->" in st.split("[")[0] and label_box(st)]
boxes = {i: label_box(out[i]) for i in idx}

# the state boxes are obstacles too: a label on one is as unreadable as a label on another
# label. width/height are read SEPARATELY because dot emits attributes alphabetically,
# so height precedes width and a combined "width...height" pattern never matches.
obstacles = []
for st in out:
    if "->" in st.split("[")[0]:
        continue
    m = re.match(r'\s*"([^"\[]+)"\s*\[', st)
    mp, mw, mh = POSVAL.search(st), W_RE.search(st), H_RE.search(st)
    if m and mp and mw and mh and m.group(1) in pnodes:
        obstacles.append((float(mp.group(1)), float(mp.group(2)),
                          float(mw.group(1)) * 36, float(mh.group(1)) * 36))
assert len(obstacles) == len(pnodes), f"{len(obstacles)} obstacles, expected {len(pnodes)}"

# the arrows themselves are obstacles: a label sitting on a dashed line is as hard to
# read as one sitting on another label. Each spline is sampled into points (the control
# polygon, subdivided once) and those points are treated like tiny obstacles.
SPL = re.compile(r'\bpos="e,([-\d.]+),([-\d.]+)\s+([^"]*)"')
samples = []
for st in out:
    m = SPL.search(st)
    if not m or "->" not in st.split("[")[0]:
        continue
    pts = [(float(m.group(1)), float(m.group(2)))]
    pts += [tuple(float(v) for v in p.split(",")) for p in m.group(3).split()]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        samples.append((x0, y0))
        samples.append(((x0 + x1) / 2, (y0 + y1) / 2))     # subdivide once
    samples.append(pts[-1])

# A label must stay next to the edge it names, so its total displacement is capped; a
# label shoved halfway across the drawing is worse than one that overlaps a little.
CAP = 26.0
start_y = {i: boxes[i][1] for i in idx}

PAD = 2.0
for _ in range(200):
    worst = 0.0
    for a in idx:
        for b in idx:
            if b <= a:
                continue
            xa, ya, wa, ha = boxes[a]
            xb, yb, wb, hb = boxes[b]
            ox, oy = (wa + wb + PAD) - abs(xa - xb), (ha + hb + PAD) - abs(ya - yb)
            if ox <= 0 or oy <= 0:
                continue
            worst = max(worst, oy)
            # separate along y: an edge label has far more room above and below its route
            # than along it, and moving it sideways slides it off its own arc
            step = oy / 2 + 0.1
            if ya >= yb:
                boxes[a][1] += step; boxes[b][1] -= step
            else:
                boxes[a][1] -= step; boxes[b][1] += step
    for a in idx:
        xa, ya, wa, ha = boxes[a]
        for ox_, oy_, ow, oh in obstacles:
            dx_, dy_ = (wa + ow + PAD) - abs(xa - ox_), (ha + oh + PAD) - abs(ya - oy_)
            if dx_ <= 0 or dy_ <= 0:
                continue
            worst = max(worst, dy_)
            boxes[a][1] += (dy_ + 0.1) * (1 if ya >= oy_ else -1)
            ya = boxes[a][1]
    for a in idx:                          # and off the arrows
        xa, ya, wa, ha = boxes[a]
        if abs(ya - start_y[a]) >= CAP:
            continue                       # already as far from its own edge as allowed
        hit = [(sx, sy) for sx, sy in samples
               if abs(sx - xa) < wa + 1.0 and abs(sy - ya) < ha + 1.0]
        if not hit:
            continue
        need = max(ha + 1.0 - abs(sy - ya) for _, sy in hit) + 0.6
        up = sum(1 for _, sy in hit if sy < ya)
        boxes[a][1] += need if up >= len(hit) - up else -need
        worst = max(worst, need)
    if worst == 0.0:
        break
nudged = 0
for i in idx:
    x, y, _, _ = boxes[i]
    new = f'lp="{x:.3f},{y:.3f}"'
    if new not in out[i]:
        out[i] = LBL.sub(new, out[i], count=1)
        nudged += 1
stuck = [i for i in idx if abs(boxes[i][1] - start_y[i]) >= CAP]
print(f"separated {nudged} of {len(idx)} edge labels; "
      f"{len(stuck)} hit the {CAP:.0f}pt displacement cap")

body = "\n".join(out)
head, sep, tail = body.partition("subgraph cluster_key")
assert sep, "legend cluster not found in the laid-out graph"
body = head + sep + re.sub(
    r'bb="([-\d.,]+)"',
    lambda m: 'bb="' + ",".join(
        f"{float(v) + DELTA['k1'][i % 2]:.3f}"
        for i, v in enumerate(m.group(1).split(","))) + '"',
    tail, count=1)

dot = os.path.join(HERE, "reachability_model_v4_annotated.dot")
open(dot, "w").write(body)
for ext in ("pdf", "png"):
    subprocess.run(["neato", "-n2", f"-T{ext}"] + (["-Gdpi=170"] if ext == "png" else []) +
                   [dot, "-o", os.path.join(HERE, f"fig_reachability_model_v4_annotated.{ext}")],
                   check=True)

# the lift is measured, not assumed: against a node that stayed put
before, after = positions(laid), positions(open(dot).read())
for n, want in sorted(DELTA.items()):
    if n not in before or n not in after:
        continue                            # legend point-nodes are not always emitted
    got = tuple((after[n][i] - after[REF][i]) - (before[n][i] - before[REF][i])
                for i in (0, 1))
    assert all(abs(got[i] - want[i]) <= 0.5 for i in (0, 1)), (
        f"{n} moved ({got[0]:.1f},{got[1]:.1f})pt, expected ({want[0]:.1f},{want[1]:.1f})pt")
    if not n.startswith("k"):
        print(f"{n:8s} moved {got[0]/72:+.3f} in horizontally, {got[1]/72:+.3f} in "
              f"vertically (measured against {REF})")
print(f"legend   moved {DELTA['k1'][0]/72:+.3f} in horizontally, "
      f"{DELTA['k1'][1]/72:+.3f} in vertically")

worst = sorted(k for k, v in proj_d.items() if v == max(proj_d.values()))
busiest = max(entry.items(), key=lambda kv: kv[1])
print(f"{len(pnodes)} states annotated; max d = {max(proj_d.values())} at {', '.join(worst)}")
print(f"{sum(entry.values())} conditions placed over {len(entry)} states; "
      f"busiest {busiest[0]} with {busiest[1]}")
print("wrote fig_reachability_model_v4_annotated.{pdf,png}")
