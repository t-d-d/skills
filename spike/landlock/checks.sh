#!/usr/bin/env bash
# Spike: does the Landlock prototype (landlock_run.py) work on this machine?
# Prints facts about the kernel, then one line per check: "PASS name" or "FAIL name: detail".
# Exits 1 if any check fails.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
run=(python3 "$here/landlock_run.py")

echo "== facts"
echo "uname -r: $(uname -r)"
echo "uname -m: $(uname -m)"
if [ -r /sys/kernel/security/lsm ]; then
  echo "lsm: $(cat /sys/kernel/security/lsm)"
else
  echo "lsm: /sys/kernel/security/lsm not readable"
fi
echo "landlock abi: $(python3 "$here/abi.py")"
echo "yama ptrace_scope: $(cat /proc/sys/kernel/yama/ptrace_scope 2>/dev/null || echo 'not present')"
echo "seccomp in this process: $(grep -E '^Seccomp:' /proc/self/status | awk '{print $2}')"
echo "python3: $(python3 --version 2>&1)  node: $(node --version 2>&1)  git: $(git --version 2>&1)"
echo "strace: $(strace -V 2>&1 | head -1)"

fails=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1: $2"; fails=$((fails + 1)); }
# expect_ok NAME CMD...: the command must exit 0.
expect_ok() {
  local name="$1"; shift
  local out; out="$("$@" 2>&1)"; local rc=$?
  if [ $rc -eq 0 ]; then pass "$name"; else fail "$name" "exit $rc: $(echo "$out" | tail -2 | tr '\n' ' ')"; fi
}
# expect_same NAME CMD...: sandboxed CMD must exit 0 and print what it prints unsandboxed.
expect_same() {
  local name="$1"; shift
  local want; want="$("$@" 2>&1)"
  local out; out="$("${run[@]}" "$repo" "$list" "$@" 2>&1)"; local rc=$?
  if [ $rc -eq 0 ] && [ "$out" = "$want" ]; then pass "$name"; else fail "$name" "exit $rc, got [$(echo "$out" | tr '\n' ' ')] want [$(echo "$want" | tr '\n' ' ')]"; fi
}
# expect_refused NAME CMD...: the command must fail with a permission error.
expect_refused() {
  local name="$1"; shift
  local out; out="$("$@" 2>&1)"; local rc=$?
  if [ $rc -ne 0 ] && echo "$out" | grep -qi 'permission denied\|EACCES'; then
    pass "$name"
  else
    fail "$name" "exit $rc: $(echo "$out" | tail -2 | tr '\n' ' ')"
  fi
}

# A small git repo in a temp folder, with one link inside it and one beside it pointing in.
# Under RUNNER_TEMP where set, so /tmp is a sibling of the repo's folders, as in real use.
tmp="$(mktemp -d "${RUNNER_TEMP:-/tmp}/llspike.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
mkdir -p "$repo/sub" "$tmp/side"
echo declared > "$repo/a.txt"
echo secret > "$repo/secret.txt"
echo sub > "$repo/sub/b.txt"
ln -s secret.txt "$repo/inlink"
ln -s "$repo/secret.txt" "$tmp/outlink"
git -C "$repo" init -q
git -C "$repo" -c user.name=spike -c user.email=spike@example.com add -A
git -C "$repo" -c user.name=spike -c user.email=spike@example.com commit -qm init
printf 'a.txt\nsub/b.txt\n' > "$tmp/declared"
# The same repo with .git declared, for the git check.
printf 'a.txt\nsub/b.txt\n.git\n' > "$tmp/declared-git"

echo "== checks"
# Control: the same reads with no Landlock all work.
expect_ok control-unrestricted-read cat "$repo/secret.txt"

expect_ok declared-read "${run[@]}" "$repo" "$tmp/declared" cat "$repo/a.txt"
expect_ok declared-read-subfolder "${run[@]}" "$repo" "$tmp/declared" cat "$repo/sub/b.txt"
expect_ok list-repo-folder "${run[@]}" "$repo" "$tmp/declared" ls "$repo"
expect_refused undeclared-read "${run[@]}" "$repo" "$tmp/declared" cat "$repo/secret.txt"
expect_refused undeclared-read-dotdot "${run[@]}" "$repo" "$tmp/declared" cat "$repo/sub/../secret.txt"
expect_refused undeclared-read-cd-relative "${run[@]}" "$repo" "$tmp/declared" sh -c "cd '$repo/sub' && cat ../secret.txt"
expect_refused undeclared-read-repo-symlink "${run[@]}" "$repo" "$tmp/declared" cat "$repo/inlink"
expect_refused undeclared-read-outside-symlink "${run[@]}" "$repo" "$tmp/declared" cat "$tmp/outlink"
expect_ok write-under-out "${run[@]}" "$repo" "$tmp/declared" sh -c "echo x > '$repo/out/ok.txt'"
expect_ok write-outside-repo-sibling-folder "${run[@]}" "$repo" "$tmp/declared" sh -c "echo x > '$tmp/side/beside.txt'"
# The prototype grants nothing on the repo's own ancestors, so a new file directly in one is refused.
expect_refused create-file-in-repo-ancestor "${run[@]}" "$repo" "$tmp/declared" sh -c "echo x > '$tmp/beside.txt'"
expect_refused write-in-repo-outside-out "${run[@]}" "$repo" "$tmp/declared" sh -c "echo x > '$repo/new.txt'"
expect_refused overwrite-declared-file "${run[@]}" "$repo" "$tmp/declared" sh -c "echo x > '$repo/a.txt'"

expect_ok node-starts-and-reads-declared "${run[@]}" "$repo" "$tmp/declared" node -e "process.stdout.write(require('fs').readFileSync('$repo/a.txt','utf8'))"
expect_refused node-undeclared-read "${run[@]}" "$repo" "$tmp/declared" node -e "require('fs').readFileSync('$repo/secret.txt')"
expect_ok git-starts "${run[@]}" "$repo" "$tmp/declared" git --version
list="$tmp/declared-git"
expect_same git-log-with-dotgit-declared git -C "$repo" log --oneline
# git status rereads a file whose stat it cannot trust; under the sandbox an undeclared one may show as changed.
expect_same git-status-with-dotgit-declared git -C "$repo" status --short
sleep 2; touch "$repo/secret.txt"
expect_same git-status-after-touching-undeclared git -C "$repo" status --short
# git itself is refused an undeclared file too.
expect_refused git-undeclared-read "${run[@]}" "$repo" "$tmp/declared-git" git -C "$repo" diff --no-index /dev/null "$repo/secret.txt"

# strace outside, tracing the restricted child: the refused open shows as EACCES in the trace.
strace -f -o "$tmp/outer.trace" "${run[@]}" "$repo" "$tmp/declared" cat "$repo/secret.txt" >/dev/null 2>&1
if grep -q 'secret.txt.*EACCES' "$tmp/outer.trace"; then
  pass strace-outside-traces-child
else
  fail strace-outside-traces-child "no EACCES open of secret.txt in trace: $(grep secret.txt "$tmp/outer.trace" | tail -2 | tr '\n' ' ')"
fi
# strace inside the restricted process, tracing its own child.
"${run[@]}" "$repo" "$tmp/declared" strace -f -o "$repo/out/inner.trace" sh -c "cat '$repo/a.txt'; cat '$repo/secret.txt'" >/dev/null 2>&1
if grep -q 'openat(.*a.txt", O_RDONLY.*= [0-9]' "$repo/out/inner.trace" 2>/dev/null && grep -q 'secret.txt.*EACCES' "$repo/out/inner.trace"; then
  pass strace-inside-traces-child
else
  fail strace-inside-traces-child "$(tail -3 "$repo/out/inner.trace" 2>&1 | tr '\n' ' ')"
fi

echo "== $fails failed"
[ $fails -eq 0 ]
