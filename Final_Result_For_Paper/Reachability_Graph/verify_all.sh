#!/usr/bin/env bash
# Reproduce the whole TLA+/TLC result from scratch. Fails loudly at the first step
# that does not hold -- there is no path through this script that reports success
# on a broken model.
#
#   1. TLC          exhaustive check of SwapV4.tla (deadlock + 6 invariants + <>Settled)
#   2. cross-check  TLC's dump vs docs/reachability_v4.py vs the 30 measured conditions
#   3. figure       drawn from TLC's own dump
#   4. catalogue    what every edge is, and why it exists
#   5. model-vs-run the python model vs the 30 measured conditions
#   6. audit        fig_reachability_model_v4.pdf vs TLC (nodes, edges, labels, caption)
#   7. audit        the same figure vs the 30-condition table
#   8. LaTeX        macros and caption, every number read back from the JSON
#   9. controls     two mutants that MUST fail, proving the checks are armed
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

echo "=== 1/9  TLC ==============================================================="
./run_tlc.sh > /dev/null
grep -q "Model checking completed. No error has been found." tlc_run.log \
  || { echo "TLC reported an error:"; tail -40 tlc_run.log; exit 1; }
grep -E "distinct states found|The depth of the complete" tlc_run.log

echo
echo "=== 2/9  cross-check ======================================================="
python3 tlc_crosscheck_v4.py

echo
echo "=== 3/9  figure ============================================================"
python3 plot_reachability_tlc_v4.py

echo
echo "=== 4/9  edge catalogue ===================================================="
python3 gen_edge_catalogue_v4.py

echo
echo "=== 5/9  model vs live run ================================================="
python3 verify_reachability_v4.py | tail -22

echo
echo "=== 6/9  audit of fig_reachability_model_v4 vs TLC ========================="
# regenerate the .dot each PDF is rendered from, then check the PICTURES against TLC.
# Both variants are audited -- they differ only in lettering, so a labelling change
# must never silently alter which transitions are drawn.
VARIANTS=("" "_annotated")
for v in "${VARIANTS[@]}"; do python3 "plot_reachability_model_v4$v.py" > /dev/null; done
for v in "${VARIANTS[@]}"; do
  echo "--- reachability_model_v4$v.dot"
  python3 audit_model_fig_vs_tlc.py "reachability_model_v4$v.dot" | grep -E "OK$|MISMATCH|WRONG|VERDICT"
done

echo
echo "=== 7/9  audit of the figure vs the 30-condition table ====================="
python3 audit_figure_vs_table_v4.py

echo
echo "=== 8/9  LaTeX ============================================================="
python3 gen_tla_tex.py
python3 gen_figure_caption.py annotated

echo
echo "=== 9/9  negative controls ================================================="
./negative_control.sh

echo
echo "ALL CHECKS PASSED"
