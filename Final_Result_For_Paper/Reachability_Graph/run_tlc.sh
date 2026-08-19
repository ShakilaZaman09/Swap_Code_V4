#!/usr/bin/env bash
# Run TLC on SwapV4 and dump the full reachable state graph.
#
# Deadlock checking is TLC's DEFAULT and is deliberately left on: the -deadlock
# flag would turn it off.  Terminal states carry an explicit `Done` stuttering
# step, so a deadlock report can only mean a NON-settled state with nothing
# enabled -- which is the property under test.
#
# Out: tlc_run.log, tlc_states.dot
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

# tla2tools.jar: env override, then the usual locations.
JAR="${TLA_JAR:-}"
for c in "$HOME/tla/tla2tools.jar" "$HOME/tla2tools.jar" /usr/local/lib/tla2tools.jar; do
  [ -n "$JAR" ] && break
  [ -f "$c" ] && JAR="$c"
done
if [ -z "$JAR" ]; then echo "tla2tools.jar not found; set TLA_JAR" >&2; exit 2; fi

# java: PATH first, then the Homebrew keg (macOS commonly leaves it unlinked).
JAVA="$(command -v java 2>/dev/null || true)"
if ! "$JAVA" -version >/dev/null 2>&1; then JAVA=""; fi
for c in /opt/homebrew/opt/openjdk/bin/java /usr/local/opt/openjdk/bin/java; do
  [ -n "$JAVA" ] && break
  [ -x "$c" ] && JAVA="$c"
done
if [ -z "$JAVA" ]; then echo "no java runtime found" >&2; exit 2; fi

echo "java : $JAVA"
echo "jar  : $JAR"
"$JAVA" -version 2>&1 | head -1

rm -rf tlc_states*.dot tlc_run.log states
"$JAVA" -XX:+UseParallelGC -jar "$JAR" \
    -config SwapV4.cfg \
    -workers auto \
    -cleanup \
    -dump dot,actionlabels tlc_states.dot \
    SwapV4.tla 2>&1 | tee tlc_run.log
rc=${PIPESTATUS[0]}

echo
if grep -q "Model checking completed. No error has been found." tlc_run.log; then
  echo "TLC: no error found (invariants + liveness + deadlock all hold)"
else
  echo "TLC: check tlc_run.log -- an error was reported"
fi
# TLC writes the dot dump as <name>.dot; normalise the name if it added one.
[ -f tlc_states.dot.dot ] && mv tlc_states.dot.dot tlc_states.dot
ls -l tlc_states.dot 2>/dev/null
exit $rc
