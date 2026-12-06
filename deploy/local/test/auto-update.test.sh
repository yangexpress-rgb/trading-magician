#!/bin/bash
# Tests the evening auto-update (N638, ADR 0170 B1) without Docker: a throwaway
# git origin and clone, and stand-ins for docker and curl that record their calls.
# Needs GNU date (Linux, as in CI). Run: bash deploy/local/test/auto-update.test.sh
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
pass() { printf 'ok   %s\n' "$*"; }

git config --global init.defaultBranch main 2> /dev/null || true
# An origin with one commit, and the install's checkout of it.
git init -q --bare -b main "$WORK/origin.git"
git clone -q "$WORK/origin.git" "$WORK/seed" 2> /dev/null
(cd "$WORK/seed" && git checkout -q -b main && mkdir -p deploy/local && cp "$SRC/tm" deploy/local/tm &&
  printf 'deploy/local/*.env\ndeploy/local/.env\ndeploy/local/update.log\ndeploy/local/.auto-update-day\n' > .gitignore &&
  git add -A && git -c user.email=t@t -c user.name=t commit -q -m one && git push -q origin main)
git clone -q "$WORK/origin.git" "$WORK/install"
HERE="$WORK/install/deploy/local"
touch "$HERE/.env" "$HERE/web.env" "$HERE/worker.env"

push_commit() {
  (cd "$WORK/seed" && echo "$1" > "file-$1" && git add -A &&
    git -c user.email=t@t -c user.name=t commit -q -m "$1" && git push -q origin main)
  git -C "$WORK/seed" rev-parse HEAD
}

# Stand-ins: docker records every call; FAKE_BUILD / FAKE_UP_FAILS choose failures.
mkdir -p "$WORK/bin"
cat > "$WORK/bin/docker" <<'STUB'
#!/bin/bash
echo "docker $*" >> "$CALLS"
args="$*"
case "$args" in
  info*) exit 0 ;;
  "image inspect"*) exit 0 ;;
  "image tag"*) exit 0 ;;
  ps*) exit 0 ;;
esac
case "$args" in
  *install:notify*) echo "NOTIFY ${args#*install:notify }" >> "$CALLS"; exit 0 ;;
  *" build"*) exit "${FAKE_BUILD:-0}" ;;
  *" up -d --remove-orphans"*)
    n=$(cat "$CALLS.up" 2> /dev/null || echo 0); echo $((n + 1)) > "$CALLS.up"
    [ "$n" -lt "${FAKE_UP_FAILS:-0}" ] && exit 1
    exit 0 ;;
  *" port web 3000"*) echo "127.0.0.1:3000"; exit 0 ;;
  *" ps "*) exit 0 ;;
esac
exit 0
STUB
printf '#!/bin/bash\nexit 0\n' > "$WORK/bin/curl"
chmod +x "$WORK/bin/docker" "$WORK/bin/curl"
export PATH="$WORK/bin:$PATH" CALLS="$WORK/calls"

run_auto() { : > "$CALLS"; rm -f "$CALLS.up"; TM_TEST_NOW="$1" "$HERE/tm" update --auto || true; }
head_of() { git -C "$WORK/install" rev-parse HEAD; }

first="$(head_of)"

# 1. Outside the evening window nothing happens.
run_auto "2026-12-14 15:00"
[ ! -s "$CALLS" ] || fail "ran outside the window: $(cat "$CALLS")"
[ ! -f "$HERE/.auto-update-day" ] || fail "marked a day outside the window"
pass "outside 8:15-11:59 PM New York it does nothing"

# 2. In the window with nothing new on main: no notification.
run_auto "2026-12-14 20:20"
grep -q NOTIFY "$CALLS" && fail "notified with nothing new"
grep -q "nothing new on main" "$HERE/update.log" || fail "no log line for nothing new"
pass "nothing new on main: logged, no notification"

# 3. Same evening again: skipped (once an evening).
second="$(push_commit two)"
run_auto "2026-12-14 21:00"
[ "$(head_of)" = "$first" ] || fail "updated twice in one evening"
pass "once an evening"

# 4. Next evening: a new commit is built, started and notified from -> to.
run_auto "2026-12-15 20:16"
[ "$(head_of)" = "$second" ] || fail "did not move to the new commit"
grep -q "NOTIFY --from $first --to $second --result ok --trigger auto" "$CALLS" || fail "no ok notification: $(cat "$CALLS")"
grep -q "compose.* build" "$CALLS" || fail "did not build"
pass "applies main's latest commit and notifies from/to, ok"

# 5. A failed build changes nothing that runs, and says so.
third="$(push_commit three)"
FAKE_BUILD=1 run_auto "2026-12-16 20:30"
[ "$(head_of)" = "$second" ] || fail "checkout moved after a failed build"
grep -q "NOTIFY --from $second --to $third --result failed --trigger auto --step build" "$CALLS" || fail "no build failure notification: $(cat "$CALLS")"
grep -q "up -d --remove-orphans" "$CALLS" && fail "restarted after a failed build"
pass "failed build: previous version keeps running, notification says build"

# 6. A failed start goes back to the previous commit and images, and says so.
FAKE_UP_FAILS=1 run_auto "2026-12-17 20:30"
[ "$(head_of)" = "$second" ] || fail "not back on the previous commit after a failed start"
grep -q "image tag trading-magician-local:previous trading-magician-local:latest" "$CALLS" || fail "previous images not restored"
grep -q "NOTIFY --from $second --to $third --result failed --trigger auto --step start" "$CALLS" || fail "no start failure notification"
pass "failed start: rolled back to the previous commit and images, notification says start"

# 7. The market-hours refusal still applies (a test clock inside the session).
sed -i 's/\[ "$((10#$hm))" -ge 2015 \]/[ "$((10#$hm))" -ge 0 ]/' "$HERE/tm"
run_auto "2026-12-18 10:00"
grep -q "refused: market hours" "$HERE/update.log" || fail "no market-hours refusal"
[ "$(head_of)" = "$second" ] || fail "updated during market hours"
pass "market hours (holidays counted as open) refuse, never ask"

echo "all auto-update tests passed"
