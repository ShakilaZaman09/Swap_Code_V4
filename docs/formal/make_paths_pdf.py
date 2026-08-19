#!/usr/bin/env python3
"""
Render every reachable simple path of SwapStateMachineV2 (from model_check.py) to
a COLORFUL 1-page PDF: reachable_paths.pdf. States are colour-coded by role
(success / refund / reject / recovery), terminals bold, rollback labels tinted.
Run: python3 make_paths_pdf.py   (needs model_check.py alongside; compiles with tectonic)
"""
import os, subprocess, collections
import model_check as mc

HERE = os.path.dirname(os.path.abspath(__file__))
paths = mc.get_paths()

ABBR = {
    "lockEth": "lock", "mirrorBtcLock": "mLock", "mirrorBtcRedeem": "mRdm",
    "redeemWithSecret": "rdm", "finalizeRedeem": "fin",
    "btcRedeem": "bRdm", "btcRefund": "bRfd",
    "R1 refund": "R1", "R3 flagReorg": "flagR", "R3 reorgB": "reorgB",
    "R3 resume": "res", "R3 resumeB": "resB", "R3->R1 escape": "esc",
    "R4 openDispute": "disp", "R4 verdict: claim": "clm",
    "R4 verdict: refund": "vrfd", "R5 reject": "rejE", "R5 rejectB": "rejB",
}

# colour a single component (e-part or b-part) by its role
def col(tok):
    if tok in ("E4", "B2"):                 c, bold = "ok",  True   # success/redeem
    elif tok in ("E5", "B3"):               c, bold = "rf",  True   # refund/abort
    elif tok in ("ES", "BS"):               c, bold = "rj",  True   # reject
    elif tok in ("ER", "ED", "BR"):         c, bold = "rc",  False  # recovery/transient
    else:                                   c, bold = "nm",  False  # normal progress
    t = tok.replace("_", "\\_")
    return (rf"\textbf{{\textcolor{{{c}}}{{{t}}}}}" if bold else rf"\textcolor{{{c}}}{{{t}}}")

def lab_col(lab):
    if   lab.startswith("R1"): return "rf"
    elif lab.startswith("R3"): return "rc"
    elif lab.startswith("R4"): return "rc"
    elif lab.startswith("R5"): return "rj"
    return "nm"

def fmt(p):
    out = []
    for (st, lab) in p:
        e, b = st
        out.append(f"{col(e)}\\!/\\!{col(b)}")
        if lab is not None:
            out.append(rf"$\!\xrightarrow{{\text{{\tiny \textcolor{{{lab_col(lab)}}}{{{ABBR.get(lab, lab)}}}}}}}\!$")
    return "$" + "".join(out).replace("$", "") + "$"  # keep math mode contiguous

by_term = collections.OrderedDict()
for p in sorted(paths, key=lambda p: ("/".join(p[-1][0]), len(p))):
    by_term.setdefault("/".join(p[-1][0]), []).append(p)

# header colour per terminal group
HEAD = {"E4/B2": ("ok", "SUCCESS", "Bob gets ETH, Alice gets BTC"),
        "E5/B3": ("rf", "FAIR ABORT", "both legs refunded"),
        "E5/BS": ("rj", "ABORT", "ETH refunded, BTC setup rejected"),
        "ES/BS": ("rj", "SETUP REJECTED", "no funds moved")}

nS, nR, nP = len(mc.__dict__["S"]), len(mc.__dict__["R"]), len(paths)
tex = [r"\documentclass[8pt]{extarticle}",
       r"\usepackage[margin=0.28in]{geometry}",
       r"\usepackage{amsmath,mathtools,multicol}",
       r"\usepackage[inline]{enumitem}",
       r"\usepackage[dvipsnames]{xcolor}",
       # palette
       r"\definecolor{ok}{HTML}{1B7F3B}\definecolor{rf}{HTML}{1F5FBF}",
       r"\definecolor{rj}{HTML}{7A7A7A}\definecolor{rc}{HTML}{C9770A}",
       r"\definecolor{nm}{HTML}{222222}",
       r"\setlength{\parindent}{0pt}\setlength{\columnsep}{8pt}\pagestyle{empty}",
       r"\linespread{0.80}\setlength{\mathsurround}{0pt}",
       r"\newcommand{\gh}[3]{\colorbox{#1}{\textcolor{white}{\bfseries\tiny~#2~}}"
       r"{\tiny\,#3}\par\vspace{0.5pt}}",
       r"\begin{document}",
       r"\begin{center}{\Large\bfseries All Reachable Path Traces --- SwapStateMachineV2}\end{center}\vspace{1pt}",
       (r"{\small We enumerate \emph{every} reachable simple path of the product automaton "
        r"$\mathcal{M}=\mathcal{M}_E\otimes\mathcal{M}_B$. "
        rf"The model has {nS} reachable states and {nR} transitions with recovery diameter $D{{=}}2$. "
        rf"All {nP} paths terminate in a fair terminal of "
        r"$\mathcal{T}_f=\{E_4/B_2,\,E_5/B_3,\,E_5/B_S,\,E_S/B_S\}$, and the grab-both terminal "
        r"$E_5/B_2$ never appears --- an exhaustive, visual witness of atomicity and deadlock-freedom.}\\[3pt]"),
       (r"{\scriptsize\textbf{States:} \textcolor{ok}{success/redeem}\,$\bullet$\,"
        r"\textcolor{rf}{refund/abort}\,$\bullet$\,\textcolor{rj}{rejected}\,$\bullet$\,"
        r"\textcolor{rc}{recovery}\,$\bullet$\,\textcolor{nm}{progress}. \quad"
        r"\textbf{Labels:} lock, mLock=mirrorLock, mRdm=mirrorRedeem, rdm=redeemWithSecret, fin=finalize, "
        r"bRdm/bRfd=BTC redeem/refund, R1=refund, flagR/res/resB=hold/resume, reorgB, esc=escape, "
        r"disp=dispute, clm/vrfd=verdict, rejE/rejB=reject.}\\[3pt]"),
       r"\begin{multicols}{3}\tiny\raggedcolumns\raggedright"]
for term, ps in by_term.items():
    c, name, desc = HEAD[term]
    tex.append(rf"\gh{{{c}}}{{{name}: {term}}}{{{desc} ({len(ps)})}}")
    tex.append(r"\begin{enumerate}[leftmargin=1.15em,itemsep=0.2pt,topsep=0.2pt,parsep=0pt,label={\tiny\arabic*.}]")
    for p in ps:
        tex.append(r"\item " + fmt(p))
    tex.append(r"\end{enumerate}")
tex.append(r"\end{multicols}")
tex.append(r"\end{document}")

texfile = os.path.join(HERE, "reachable_paths.tex")
open(texfile, "w").write("\n".join(tex))
subprocess.run(["tectonic", texfile], cwd=HERE, check=True,
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(f"wrote reachable_paths.pdf  ({len(paths)} paths, colourful 1-page)")
