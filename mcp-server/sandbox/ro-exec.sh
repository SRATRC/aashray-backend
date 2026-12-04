#!/usr/bin/env bash
# Runs ONE command that can read the whole server and change nothing.
#
# tools/shell.js starts it as root inside fresh namespaces:
#   unshare --mount --net --ipc --propagation private -- bash ro-exec.sh '<command>'
#
# What makes the command read-only is the kernel, not a filter on its text:
#   1. every filesystem is remounted read-only in this private mount namespace;
#   2. /dev is rebuilt with harmless devices only, so no raw disk can be opened;
#   3. the paths in RO_HIDE (secret files and folders) are covered with empty mounts;
#   4. every unix socket under /run and /tmp is covered, the D-Bus system bus included,
#      so the command cannot ask systemd, journald or any other service to do something;
#   5. the command runs as a user id that owns no file and no process, with one
#      capability only: read any file (CAP_DAC_READ_SEARCH). It cannot gain more, and it
#      cannot signal any other process. CAP_SYSLOG is left out on purpose: it would also
#      allow clearing the kernel log. `journalctl -k` reads the same messages from disk.
#   6. the network namespace is empty.
#
# The pid namespace is NOT replaced, on purpose: `ps` and `top` must see the host.
#
# Setup fails closed: if any step fails, the command does not run (exit 97).
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

SETUP_FAILED=97
die() { echo "read-only sandbox setup failed: $1" >&2; exit "$SETUP_FAILED"; }

[ "$(id -u)" = 0 ] || die 'must start as root'
[ $# -eq 1 ] || die 'expected exactly one argument, the command'
CMD=$1
TIMEOUT=${RO_TIMEOUT:-20}
RUN_UID=${RO_UID:?}
RUN_GID=${RO_GID:?}

# Read both lists before /dev changes: process substitution needs /dev/fd.
mapfile -t MOUNTS < <(awk '{ for (i = 7; i <= NF; i++) if ($i == "-") { print $(i + 1), $5; break } }' /proc/self/mountinfo)
mapfile -t SOCKETS < <(find /run /tmp /var/tmp -type s 2>/dev/null || true)

# Filesystems the kernel serves from memory. Some refuse a read-only remount; the
# command cannot write to them as an unprivileged user in any case.
is_kernel_fs() {
  case $1 in
    proc|sysfs|cgroup|cgroup2|devpts|securityfs|debugfs|tracefs|pstore|bpf|configfs|fusectl|mqueue|hugetlbfs|binfmt_misc|autofs|efivarfs|rpc_pipefs|nsfs) return 0 ;;
    *) return 1 ;;
  esac
}

# 1. Read-only everywhere.
for entry in "${MOUNTS[@]}"; do
  fstype=${entry%% *}
  mountpoint=$(printf '%b' "${entry#* }")
  case $mountpoint in /dev | /dev/*) continue ;; esac # replaced below
  if ! mount -o remount,bind,ro "$mountpoint" 2>/dev/null; then
    is_kernel_fs "$fstype" || die "cannot make $mountpoint read-only"
  fi
done

# 2. A new /dev. The old one (disks, memory, terminals) is no longer reachable.
mount -t tmpfs -o mode=755,nosuid,noexec,size=64k tmpfs /dev || die 'cannot replace /dev'
mknod -m 666 /dev/null c 1 3
mknod -m 666 /dev/zero c 1 5
mknod -m 666 /dev/full c 1 7
mknod -m 444 /dev/random c 1 8
mknod -m 444 /dev/urandom c 1 9
ln -s /proc/self/fd /dev/fd
ln -s /proc/self/fd/0 /dev/stdin
ln -s /proc/self/fd/1 /dev/stdout
ln -s /proc/self/fd/2 /dev/stderr
mount -o remount,ro,mode=755,nosuid,noexec /dev || die 'cannot make /dev read-only'

# 3 and 4. Cover secret paths and sockets. A folder becomes an empty folder, anything
# else becomes /dev/null. `mount` follows links, so a link to a secret is covered too.
hide() {
  local target=$1
  [ -e "$target" ] || return 0
  if [ -d "$target" ]; then
    mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=555 tmpfs "$target" || die "cannot hide $target"
  else
    mount --bind /dev/null "$target" || die "cannot hide $target"
  fi
}
while IFS= read -r target; do
  [ -n "$target" ] && hide "$target"
done <<< "${RO_HIDE:-}"
for target in "${SOCKETS[@]}"; do hide "$target"; done

# 5 and 6. Drop to the unprivileged user and run. tools/shell.js kills whatever the
# command leaves behind: nothing else on the server runs as this user id.
exec setpriv \
  --reuid="$RUN_UID" --regid="$RUN_GID" --clear-groups \
  --inh-caps=-all,+dac_read_search \
  --ambient-caps=-all,+dac_read_search \
  --bounding-set=-all,+dac_read_search \
  --no-new-privs \
  -- nice -n 10 ionice -c 3 prlimit --fsize=0 --core=0 --nproc=256 \
  -- timeout --kill-after=2 "$TIMEOUT" bash -c "$CMD"
