#!/usr/bin/env bash
# Runs ONE command that can read the whole server and change nothing.
#
# tools/shell.js starts it as root, as a transient systemd service, inside fresh namespaces:
#   systemd-run --pipe --wait -p MemoryMax=... -p SystemCallFilter=~... \
#     -- unshare --mount --net --ipc --propagation private -- bash ro-exec.sh
# Standard input: line 1 is the command in base64, each later line is a path to hide.
#
# What makes the command read-only is the kernel, not a filter on its text:
#   1. every filesystem is remounted read-only in this private mount namespace;
#   2. /dev is rebuilt with harmless devices only, so no raw disk can be opened;
#   3. the secret files and folders on standard input are covered with empty mounts;
#   4. every unix socket and named pipe under /run and /tmp is covered, the D-Bus system
#      bus included, so the command cannot ask systemd, journald or any other service to
#      do something. The service's system call filter also refuses to create a socket;
#   5. the command runs as a user id that owns no file and no process, with one
#      capability only: read any file (CAP_DAC_READ_SEARCH). It cannot gain more, and it
#      cannot signal any other process. CAP_SYSLOG is left out on purpose: it would also
#      allow clearing the kernel log. `journalctl -k` reads the same messages from disk.
#   6. the network namespace is empty.
#
# The pid namespace is NOT replaced, on purpose: `ps` and `top` must see the host.
#
# Setup fails closed: if any step fails, the command does not run (exit 97). After the
# privilege drop the script prints $RO_READY on standard error; without that line the
# caller treats the run as "did not start", whatever the exit code.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

SETUP_FAILED=97
die() { echo "read-only sandbox setup failed: $1" >&2; exit "$SETUP_FAILED"; }

[ "$(id -u)" = 0 ] || die 'must start as root'
TIMEOUT=${RO_TIMEOUT:?}
RUN_UID=${RO_UID:?}
RUN_GID=${RO_GID:?}
READY=${RO_READY:?}

IFS= read -r CMD_B64 || die 'no command on standard input'
CMD=$(printf '%s' "$CMD_B64" | base64 -d) || die 'the command is not valid base64'
[ -n "$CMD" ] || die 'the command is empty'
mapfile -t HIDE

# One line per mount: filesystem type, mount options, filesystem options, root inside the
# filesystem, mount point. No field holds a space: the kernel writes one as \040.
mount_table() {
  awk '{ for (i = 7; i <= NF; i++) if ($i == "-") { print $(i + 1), $6, $(i + 3), $4, $5; break } }' /proc/self/mountinfo
}

# Read both lists before /dev changes.
mapfile -t MOUNTS < <(mount_table)
[ "${#MOUNTS[@]}" -gt 0 ] || die 'cannot read the mount table'
mapfile -t CHANNELS < <(find /run /tmp /var/tmp \( -type s -o -type p \) 2>/dev/null || true)

# Filesystems the kernel serves from memory. Some refuse a read-only remount; the
# command cannot write to them as an unprivileged user in any case.
is_kernel_fs() {
  case $1 in
    proc|sysfs|cgroup|cgroup2|devpts|securityfs|debugfs|tracefs|pstore|bpf|configfs|fusectl|mqueue|hugetlbfs|binfmt_misc|autofs|efivarfs|rpc_pipefs|nsfs) return 0 ;;
    *) return 1 ;;
  esac
}

# 1. Read-only everywhere, and no device files: a device node outside /dev (in a chroot or
# a container image) would give the raw disk to a command that can read any file. A bind
# remount replaces the whole flag list, so nosuid is named too and stays on.
#
# A remount that fails does not stop the setup here. Some mounts refuse it and are safe as
# they are (a snap package is a read-only image), and some cannot be reached by their path.
# The check after step 4 decides, from the mount table, whether the result is safe. The
# error is kept so that a refusal can say why. The second try tells `mount` not to add the
# options it finds in the mount table, which some filesystems reject on a remount.
declare -A REMOUNT_ERROR
for entry in "${MOUNTS[@]}"; do
  raw=${entry##* }
  mountpoint=$(printf '%b' "$raw")
  case $mountpoint in /dev | /dev/*) continue ;; esac # replaced below
  if ! error=$(mount -o remount,bind,ro,nodev,nosuid "$mountpoint" 2>&1) \
    && ! error=$(mount --options-mode ignore -o remount,bind,ro,nodev,nosuid "$mountpoint" 2>&1); then
    REMOUNT_ERROR[$raw]=${error//$'\n'/ }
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
mount -o remount,bind,ro /dev || die 'cannot make /dev read-only'

# 3 and 4. Cover secret paths, sockets and pipes. A folder becomes an empty folder, anything
# else becomes /dev/null. `mount` follows links, so a link to a secret is covered too.
hide() {
  local target=$1
  [ -e "$target" ] || return 0
  if [ -d "$target" ]; then
    error=$(mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=555 tmpfs "$target" 2>&1) || die "cannot hide $target: $error"
  else
    error=$(mount --bind /dev/null "$target" 2>&1) || die "cannot hide $target: $error"
  fi
}
for target in "${HIDE[@]}" "${CHANNELS[@]}"; do
  [ -n "$target" ] && hide "$target"
done

# Check the result, not the steps: nothing outside the kernel's own filesystems may be
# writable or serve device files. Where mounts are stacked on one path, only the last one
# listed is in use; the ones below it cannot be reached.
declare -A IN_USE
while read -r fstype options fs_options root mountpoint; do
  IN_USE[$mountpoint]="$fstype $options $fs_options $root"
done < <(mount_table)
UNSAFE=()
unsafe() { # mount point, what is wrong
  UNSAFE+=("$(printf '%b' "$1") ($fstype, $options) $2${REMOUNT_ERROR[$1]:+; remount said: ${REMOUNT_ERROR[$1]}}")
}
set -f
for mountpoint in "${!IN_USE[@]}"; do
  case $mountpoint in /dev/*) continue ;; esac # under the old /dev, out of reach
  # shellcheck disable=SC2086
  set -- ${IN_USE[$mountpoint]}
  fstype=$1 options=$2 fs_options=$3 root=$4
  is_kernel_fs "$fstype" && continue
  case ",$options,$fs_options," in
    *,ro,*) ;;
    *) unsafe "$mountpoint" 'is still writable' ;;
  esac
  # Our own /dev, and the /dev/null that covers a hidden file, must keep their device.
  if [ "$mountpoint" = /dev ] || [ "$root" = /null ]; then continue; fi
  case ",$options," in
    *,nodev,*) ;;
    *) unsafe "$mountpoint" 'still serves device files' ;;
  esac
done
set +f
# Name every unsafe mount at once, so one refused call is enough to see the whole picture.
if [ "${#UNSAFE[@]}" -gt 0 ]; then
  die "${#UNSAFE[@]} mount(s) are not safe: $(printf '%s | ' "${UNSAFE[@]:0:20}")"
fi

# 5 and 6. Drop to the unprivileged user and run. systemd kills whatever the command
# leaves behind when the service stops.
# The outer bash turns "killed by a signal" into an exit code (137 for the memory limit):
# `timeout` alone would die by the same signal and the caller would see only a failure.
# The ready line is the first thing the unprivileged shell prints: a failed privilege drop
# never reaches it, so the caller reports "did not start".
exec < /dev/null
exec setpriv \
  --reuid="$RUN_UID" --regid="$RUN_GID" --clear-groups \
  --inh-caps=-all,+dac_read_search \
  --ambient-caps=-all,+dac_read_search \
  --bounding-set=-all,+dac_read_search \
  --no-new-privs \
  -- env -u RO_TIMEOUT -u RO_UID -u RO_GID -u RO_READY \
  nice -n 10 ionice -c 3 prlimit --fsize=0 --core=0 --nproc=256 \
  -- bash -c 'echo "$2" >&2; timeout --kill-after=2 "$0" bash -c "$1"; exit $?' "$TIMEOUT" "$CMD" "$READY"
