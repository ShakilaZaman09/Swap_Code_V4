#!/usr/bin/env python3
"""
Shared annotation of the V4 reachability figure: the `d` and `[n cond.]` lines, the type
sizes, and the removal of the in-figure caption.

The numbers are load-bearing, so they are computed here rather than in the plotting
script: a second copy would be a second thing to keep in step with TLC.

  d          steps to a settled escrow over the GUARANTEED edges -- R3b restore excluded,
             because it fires only if an orphaned block re-enters the canonical chain and
             no party can force that. A finite d on every state is exactly
             deadlock-freedom, and max d is the recovery diameter.
  [n cond.]  how many of the measured deadlock conditions are driven into that state.

Both are checked against TLC's own distances before anything is drawn: a wrong number
would still render, so it is compared rather than trusted.
"""
import json, os, re, sys

from paths import HERE


def load():
    """Run the plain figure's generator and return everything the variants need.

    Returns (base_dot_source, pnodes, proj_d, entry, ns).
    """
    plain = os.path.join(HERE, "plot_reachability_model_v4.py")
    src = open(plain).read()
    cut = src.index('dot = os.path.join(HERE, "reachability_model_v4.dot")')
    ns = {"__name__": "_plain_gen", "__file__": plain}
    o = sys.stdout
    sys.stdout = open(os.devnull, "w")          # the generator prints its own report
    exec(compile(src[:cut], plain, "exec"), ns)
    sys.stdout = o

    base = "\n".join(ns["L"])
    assert base.rstrip().endswith("}"), "expected the plain source to be a complete digraph"

    pnodes, proj_d = ns["pnodes"], {}
    for st, dv in ns["d_gtd"].items():
        k = ns["PROJ"](st)
        # worst case of the full states that project here, so the figure never flatters
        proj_d[k] = max(proj_d.get(k, 0), dv)
    assert set(proj_d) == set(pnodes), "every drawn state must have a distance"

    tlc = json.load(open(os.path.join(HERE, "tlc_graph_v4.json")))
    tlc_d = {}
    for full, dv in tlc["dist_guaranteed"].items():
        k = re.sub(r"\[[^\]]*\]", "", full).rstrip("*")
        tlc_d[k] = max(tlc_d.get(k, 0), dv)
    assert tlc_d == proj_d, "the distances drawn disagree with TLC"
    assert max(proj_d.values()) == tlc["diameter_guaranteed"], "diameter disagrees with TLC"

    entry = {}
    for r in ns["RUN"]["rows"]:
        node = r["trace"][0]["from"] if r["trace"] else r["terminal"]
        entry[node] = entry.get(node, 0) + 1
    assert sum(entry.values()) == len(ns["RUN"]["rows"]), "each condition is counted once"
    assert set(entry) <= set(pnodes), "a condition enters a state that is not drawn"

    return base, pnodes, proj_d, entry, ns


def annotate(src, pnodes, proj_d, entry, nodesep="0.24", ranksep="0.58"):
    """Add the two lines to every state, set the type, and drop the in-figure caption."""
    # Enough air for five-line labels, and no more. The plain figure's 0.18/0.5 assumes
    # three-line labels; these are five, so the boxes grow and the gaps can shrink to
    # compensate. Measured at the current 10.5pt type: 0.19/0.48 leaves the labels
    # legible without collisions at 10.5pt type; at 12pt they need 0.24/0.58, which
    # is what is set. 0.15/0.40 is shorter but crowds the labels badly.
    src = src.replace('nodesep=0.18; ranksep=0.5;',
                      f'nodesep={nodesep}; ranksep={ranksep};')
    src = src.replace('margin="0.03,0.02", height=0.28',
                      'margin="0.055,0.035", height=0.30')
    # every piece of text bold, so the figure survives being scaled down to a column
    src = src.replace('edge [fontname="Helvetica-Bold", arrowsize=0.7];',
                      'edge [fontname="Helvetica-Bold", arrowsize=0.7, fontsize=7.5];')

    # Heavier arrows and black edge text. The COLOURS are the base figure's own: the red
    # stays #C0392B (a deeper one read as muddy at print size) and the green hex is left
    # alone because audit_model_fig_vs_tlc.py identifies the fault-free path by that exact
    # value -- changing it would break the check rather than the figure, which is the
    # wrong way round. Only weight and label colour change: 1.9pt dots faded out at column
    # width, and dark-red text competed with the arrow it sat on. The recovery dots are
    # 3.2pt against the fault-free path's 4.4pt -- heavy enough to read, still
    # clearly the lighter of the two, so the green line stays the one the eye
    # follows first.
    subs = [
        ('color="#C0392B", fontcolor="#7B241C", style=dotted, penwidth=1.9, fontsize=8',
         # 48, not 52: four of the 52 projected edges are the fault-free path
         'color="#C0392B", fontcolor="#1B2631", style=dashed, penwidth=1.8, fontsize=13', 48),
        ('color="#1E8449", fontcolor="black", style=solid, penwidth=3.6, fontsize=9',
         'color="#1E8449", fontcolor="black", style=solid, penwidth=6.0, fontsize=13', 4),
        ('color="#C0392B", style=dotted, penwidth=1.1',                    # legend sample
         'color="#C0392B", style=dashed, penwidth=1.8', 1),
        ('color="#1E8449", style=solid, penwidth=3.2',                     # legend sample
         'color="#1E8449", style=solid, penwidth=5.2', 1),
    ]
    for old, new, want in subs:
        got = src.count(old)
        assert got == want, f"expected {want} of {old!r}, found {got}"
        src = src.replace(old, new)

    # Bigger type everywhere, since the figure is meant to be read at column width. The
    # node font drives the box size, so this widens the boxes further -- that is wanted,
    # not a side effect. Every count is asserted, so a change to the base generator
    # breaks the build instead of quietly leaving some text at the old size.
    text = [
        ('node [fontname="Helvetica-Bold", fontsize=9,',
         'node [fontname="Helvetica-Bold", fontsize=14,', 1),
        ('edge [fontname="Helvetica-Bold", arrowsize=0.7, fontsize=7.5];',
         'edge [fontname="Helvetica-Bold", arrowsize=0.8, fontsize=13];', 1),
        ('k1->k2[label="happy path", color="#1E8449", style=solid, penwidth=5.2, fontsize=9]',
         'k1->k2[label="happy path", color="#1E8449", style=solid, penwidth=5.2, fontsize=13]', 1),
        ('k3->k4[label="recovery", color="#C0392B", style=dashed, penwidth=1.8, fontsize=9]',
         'k3->k4[label="recovery", color="#C0392B", style=dashed, penwidth=1.8, fontsize=13]', 1),
        ('label="occupied in the live run", fontsize=8.5',
         'label="occupied in the live run", fontsize=13', 1),
        ('label="model only", fontsize=8.5',
         'label="model only", fontsize=13', 1),
    ]
    for old, new, want in text:
        got = src.count(old)
        assert got == want, f"expected {want} of {old!r}, found {got}"
        src = src.replace(old, new)

    # E5/B0's circle is sized to fit its text, and "BTC never locked" made it half again
    # the size of every other terminal for no extra meaning.
    src, n = re.subn(r'refunded,\\nBTC never locked', r'refunded,\\nno BTC lock', src)
    assert n == 1, f"expected one E5/B0 label to shorten, found {n}"


    # ---- short tags on the edges ----------------------------------------------------
    # 48 edges carrying the same dozen names in full is what makes the drawing look
    # crowded; the tag says the same thing in a third of the width. The UNABBREVIATED
    # name is kept as a tooltip -- audit_model_fig_vs_tlc.py compares that, so shortening
    # what is drawn cannot change what the figure is checked against. gen_figure_caption
    # puts the expansion in the caption.
    # Tags say what HAPPENS, not just which primitive fires: "R3b BTC hold" is readable
    # cold, "R3b flag" is not. Bare initials (R1, mRdm) were shorter still but made the
    # reader carry a key in their head, which is the wrong trade for a figure a reviewer
    # meets once.
    TAG = {
        "lockEth": "lock ETH",
        "mirrorBtcLock": "mirror lock",
        "mirrorBtcRedeem": "mirror redeem",
        "mirrorBtcRefund": "mirror refund",
        "R1 refund": "R1 refund",
        "R2 finalizeRedeem": "R2 settle",
        "R3e flagReorg": "R3e ETH hold",
        "R3e reorgResume": "R3e resume",
        "R3e escape->R1": "R3e escape",
        "R3e escape->R2": "R3e escape",
        "R3b flagBtcReorg": "R3b BTC hold",
        "R3b restore": "R3b restore",
        "R3b rollback": "R3b rollback",
        "R4 openDispute": "R4 dispute",
        "R4 verdict -> initiator": "R4 verdict",
        "R5 cancelAtE0": "R5 cancel",
        "R5 propose-reject": "R5 reject",
    }
    tagged = 0

    def to_tags(m):
        nonlocal_tagged = m.group(1)
        parts = nonlocal_tagged.split("\\n")
        unknown = [p for p in parts if p not in TAG]
        assert not unknown, f"edge label with no tag: {unknown}"
        return ('label="' + "\\n".join(TAG[p] for p in parts)
                + f'", tooltip="{nonlocal_tagged}"')

    def edge_labels(m):
        nonlocal tagged
        tagged += 1
        return m.group(0).split("[")[0] + "[" + LBL_SUB.sub(to_tags, m.group(2)) + "]"

    LBL_SUB = re.compile(r'label="((?:[^"\\]|\\.)*)"')
    src = re.sub(r'^("[^"]+" -> "[^"]+")\s*\[([^\]]*)\];', edge_labels, src, flags=re.M)
    assert tagged == 52, f"expected 52 edges to tag, tagged {tagged}"

    done = set()

    oneline = 0

    spaced = 0

    def add(m):
        nonlocal oneline, spaced
        node, lbl = m.group(1), m.group(2)
        head, *rest = lbl.split("\\n")
        # "E2 / B1" reads as a PAIR of states; "E2/B1" reads as one token. Only the
        # printed label is spaced -- the dot node identifier stays "E2/B1", which is what
        # audit_model_fig_vs_tlc.py matches against TLC's state names.
        assert head.count("/") == 1, f"unexpected state label head: {head!r}"
        head = head.replace("/", " / ")
        spaced += 1
        if not pnodes[node]:
            # Put the description on ONE line so the box grows WIDER rather than taller:
            # "E2 / B1 / lock / mirrored" becomes "E2 / B1 / lock mirrored". Only the
            # rounded boxes -- a doublecircle is sized by the DIAGONAL of its text, so one
            # long line would inflate the terminals instead of widening them, which is the
            # opposite of what shortening E5/B0's label above was for.
            if rest:
                lbl = head + "\\n" + " ".join(rest)
                oneline += 1
        else:
            lbl = "\\n".join([head] + rest)
        extra = "" if pnodes[node] else f"\\nd={proj_d[node]}"   # terminals ARE the target
        if entry.get(node):
            extra += f"\\n[{entry[node]} cond.]"
        done.add(node)
        return f'"{node}" [label="{lbl}{extra}"'

    # ANCHORED to line start. Unanchored, this also matches the HEAD of an edge
    # statement -- `"a" -> "b" [label="R3b rollback"` contains `"b" [label="..."` -- and
    # every edge picks up a bogus d= and [n cond.] of the node it points at.
    src = re.sub(r'^"([^"]+)" \[label="((?:[^"\\]|\\.)*)"', add, src, flags=re.M)
    missing = set(pnodes) - done
    assert not missing, f"never annotated: {sorted(missing)}"
    # 15 of the 19 states are rounded boxes; all of them carry a description to join
    assert oneline == len(pnodes) - sum(1 for v in pnodes.values() if v), (
        f"expected every non-terminal description on one line, did {oneline}")
    assert spaced == len(pnodes), f"spaced {spaced} state labels, expected {len(pnodes)}"

    # No in-figure caption: it lives in the generated .tex, where it can wrap. A graphviz
    # label never wraps, so a caption long enough to explain d and [n cond.] would set
    # the canvas width and squeeze the drawing.
    src, n = re.subn(r'^labelloc="t"; label="(?:[^"\\]|\\.)*";\s*$', "", src, flags=re.M)
    assert n == 1, f"expected exactly one graph caption to remove, removed {n}"
    return src


def statements(text):
    """Yield one dot statement per item.

    `dot -Tdot` prints one ATTRIBUTE per line, so a statement spans many lines and a
    node's `pos=` never sits on the same line as its name. Anything that edits a laid-out
    graph line by line silently matches nothing.
    """
    buf = []
    for line in text.splitlines():
        buf.append(line)
        if line.rstrip().endswith("];") or (not buf[0].strip().endswith(",")
                                            and "[" not in "\n".join(buf)):
            yield "\n".join(buf)
            buf = []
    if buf:
        yield "\n".join(buf)
