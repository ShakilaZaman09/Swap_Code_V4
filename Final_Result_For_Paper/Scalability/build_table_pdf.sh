#!/bin/bash
# Render the LaTeX tables in this directory to standalone PDFs for review.
# The .tex files are paper fragments (\begin{table} floats meant for \input);
# this wraps each in a minimal document sized to an acmsmall single column and
# pins the float in place so it cannot drift onto its own page.
#
# Usage:  ./build_table_pdf.sh            # all tab_*.tex here
#         ./build_table_pdf.sh foo.tex    # just one
set -e
cd "$(dirname "$0")"
FILES=${*:-$(ls tab_*.tex)}

for f in $FILES; do
  name="${f%.tex}"
  tmp="_build_${name}"
  # [t] -> [H] so the float stays put on a short page
  sed 's/\\begin{table}\[t\]/\\begin{table}[H]/' "$f" > "${tmp}_frag.tex"
  cat > "${tmp}.tex" <<EOF
\\documentclass[10pt]{article}
% acmsmall's single-column text block is ~5.5in
\\usepackage[paperwidth=5.9in,paperheight=7.2in,margin=0.2in]{geometry}
\\usepackage{booktabs,array,amsmath,float}
\\usepackage[table]{xcolor}
\\pagestyle{empty}
\\begin{document}
\\input{${tmp}_frag.tex}
\\end{document}
EOF
  tectonic -X compile "${tmp}.tex" >/dev/null 2>&1
  # crop the trailing whitespace if pdfcrop is available; harmless if not
  if command -v pdfcrop >/dev/null 2>&1; then
    pdfcrop --margins 6 "${tmp}.pdf" "${name}.pdf" >/dev/null
  else
    mv "${tmp}.pdf" "${name}.pdf"
  fi
  rm -f "${tmp}.tex" "${tmp}_frag.tex" "${tmp}.pdf"
  echo "wrote ${name}.pdf"
done
