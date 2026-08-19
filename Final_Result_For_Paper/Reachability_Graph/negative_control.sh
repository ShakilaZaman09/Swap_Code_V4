#!/usr/bin/env bash
# NEGATIVE CONTROLS. A verification that cannot fail proves nothing, so this script
# deliberately breaks the spec in two ways and REQUIRES TLC to reject each mutant.
# If a mutant passes, this script exits non-zero -- that would mean the checks in
# SwapV4.cfg are not actually armed.
#
# Each mutant is generated from SwapV4.tla by a single sed edit, so it cannot drift
# from the real spec; the diff is printed.
#
#   NC1  delete the `Done` stuttering step at settled states.
#        EXPECT: TLC reports a deadlock -- i.e. the deadlock check is live and would
#        fire on any state with nothing enabled.
#
#   NC2  delete the R3b rollback actions, leaving `restore` as the only way out of a
#        Bitcoin hold.  EXPECT: TLC refutes <>Settled -- i.e. rollback is load-bearing,
#        and the liveness result does not quietly rely on an orphaned block coming back.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

JAR="${TLA_JAR:-$HOME/tla/tla2tools.jar}"
JAVA="$(command -v java 2>/dev/null || true)"
"$JAVA" -version >/dev/null 2>&1 || JAVA=/opt/homebrew/opt/openjdk/bin/java
[ -x "$JAVA" ] || { echo "no java runtime found" >&2; exit 2; }

fail=0

run_mutant () {           # $1 = name, $2 = expected-failure description
  local nc="$1" why="$2"
  echo "--- $nc : $why"
  diff SwapV4.tla "$nc.tla" | grep -E '^[<>]' | sed 's/^/      /'
  sed -e "s/^SPECIFICATION Spec/SPECIFICATION Spec/" SwapV4.cfg > "$nc.cfg"
  "$JAVA" -jar "$JAR" -config "$nc.cfg" -workers auto -cleanup "$nc.tla" > "$nc.log" 2>&1
  if grep -q "Model checking completed. No error has been found." "$nc.log"; then
    echo "      RESULT: PASSED -- WRONG.  The check is not armed."
    fail=1
  else
    echo "      RESULT: rejected by TLC, as required."
    grep -m1 -E "Error: (Deadlock|Temporal|Invariant)|Error: .*not satisfied" "$nc.log" \
      | sed 's/^/        /' || true
  fi
  echo
}

# ---- NC1: no stuttering at settled states -> terminals become deadlocks -------------
sed -e 's/^--* MODULE SwapV4 /---------------------------------- MODULE SwapV4NCone /' \
    -e 's/^Done == Settled \/\\ UNCHANGED vars$/Done == FALSE \/\\ UNCHANGED vars/' \
    SwapV4.tla > SwapV4NCone.tla
run_mutant SwapV4NCone "settled states no longer stutter; every terminal is a sink"

# ---- NC2: no R3b rollback -> a Bitcoin hold can only be left by `restore` ------------
sed -e 's/^--* MODULE SwapV4 /---------------------------------- MODULE SwapV4NCtwo /' \
    -e 's/^  \\\/ RollbackLock \\\/ RollbackSpend$/  \\\/ FALSE/' \
    -e '/SF_vars(RollbackLock)/d' -e '/SF_vars(RollbackSpend)/d' \
    SwapV4.tla > SwapV4NCtwo.tla
run_mutant SwapV4NCtwo "R3b rollback removed; only the unforceable 'restore' leaves a hold"

rm -rf states           # TLC writes the counterexample trace here; the .log keeps it

if [ "$fail" -eq 0 ]; then
  echo "NEGATIVE CONTROLS PASSED: TLC rejects both mutants, so the checks are armed."
else
  echo "NEGATIVE CONTROLS FAILED: a mutant slipped through."
fi
exit $fail
