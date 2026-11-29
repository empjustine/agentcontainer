#!/bin/sh

# deploy-system.sh - the root half of the deploy; the dotfiles tree's
# `deploy.sh` is the user half.
#
# They are separate flows on purpose:
#
#   - different privilege: this one writes to `/etc` and asks the system manager
#     to act on it, so it runs as root. `deploy.sh` never calls sudo;
#   - different durability: `$HOME` is scratch that its owner can rebuild at any
#     time, while `/etc` is one copy per ostree deployment, so a rollback
#     restores an older `/etc` and anything installed there after that
#     deployment was created is simply not present (measured on the Bazzite
#     host: `/etc` lives under `root00/ostree/deploy/default/deploy/<csum>.0/etc`
#     while `/var` and `/var/home` are separate subvolumes);
#   - different idempotency rule: re-deploying means **installing again**, not
#     "leave whatever is there". The repository is the source of truth for every
#     file it owns, and `/etc` is not storage.
#
# Two exceptions, because neither is repository content:
#
#   - `/etc/globalping-probe/token.env` is a secret: seeded once from the
#     example with mode 0600 and never overwritten, so a pasted token survives
#     every re-deploy;
#   - a hand-made `globalping-probe` container is not ours to delete. The unit is
#     installed anyway (that is what idempotent means), but the start is skipped
#     and the message says what to remove.
#
# Usage, as root:  sudo ./deploy-system.sh
#
# Nothing here belongs in the user flow: the probe needs rootful Podman (the
# dotfiles tree's DR-051), and the pool mount, its LUKS members and the system
# users are all system-scope state.
#
# Almost nothing here is hand-written either. The pool is rendered from
# config/quadronegro/pool.json by quadronegro-render.py, which is
# unprivileged and side-effect free: "./quadronegro-render.py plan" lists the
# same targets this script installs, with new/changed/unchanged per target, so
# the deploy can be read before it is run. Only the probe is a plain copy.
#
# This script installs; it does not choose the pool's state. Enabling
# quadronegro-parked.target (so boot lands parked) and starting
# quadronegro-pool.target (so boot mounts) are operator decisions, printed at
# the end rather than taken here.

set -eu

uid=$(id -u)
if [ "$uid" -ne 0 ]; then
	printf '%s
' "deploy-system: run as root (sudo $0)" >&2
	exit 1
fi

case $0 in
	*/*) repo=${0%/*} ;;
	*) repo=. ;;
esac
repo=$(cd -- "$repo" && pwd)

changed=0
start_probe=1

# install_file <src> <dst> <mode> - always installs, says whether it changed.
# `cmp -s` keeps a re-deploy quiet when the file already matches, which is the
# ordinary case on a host that has not been rolled back.
install_file() {
	# The drop-in directories (*.service.d/) do not exist on a fresh host, and a
	# rendered tree is longer than the probe's one file, so create the parent.
	install -d -m 0755 -- "$(dirname -- "$2")"
	if [ -f "$2" ] && cmp -s -- "$1" "$2"; then
		printf '%s
' "deploy-system: $2 unchanged"
		return 0
	fi
	install -m "$3" -- "$1" "$2"
	printf '%s
' "deploy-system: $2 installed"
	changed=1
}

# globalping probe: rootful Podman, so a system Quadlet under
# /etc/containers/systemd rather than a user unit (the dotfiles tree's DR-051).
probe_src=$repo/config/quadlet/globalping-probe.container
probe_env_src=$repo/config/globalping-probe/token.env.example
probe_unit=/etc/containers/systemd/globalping-probe.container
probe_env=/etc/globalping-probe/token.env

install -d -m 0755 /etc/containers/systemd
install -d -m 0700 /etc/globalping-probe

if [ -f "$probe_env" ]; then
	printf '%s
' "deploy-system: $probe_env exists; left as it is"
else
	install -m 0600 -- "$probe_env_src" "$probe_env"
	printf '%s
' "deploy-system: $probe_env seeded from the example (0600)"
fi

install_file "$probe_src" "$probe_unit" 0644

if ! command -v podman >/dev/null 2>&1; then
	printf '%s
' "deploy-system: podman is absent; $probe_unit installed, nothing to start" >&2
	start_probe=0
elif podman container exists globalping-probe; then
	printf '%s
' "deploy-system: a hand-made globalping-probe container owns the name; stop and remove it, then re-run (unit installed, not started)" >&2
	start_probe=0
fi

# ---- the pool: rendered, then installed -------------------------------------
#
# The tree is: the mount unit, the two state targets, the close pass as a unit
# plus the script it runs, a TimeoutStartSec drop-in per LUKS member, three
# blocks for shared files (/etc/crypttab, /etc/subuid, /etc/subgid) and two
# files of their own (sysusers.d, tmpfiles.d). Quadlet is not involved: these
# are plain system units.

render_dir=$(mktemp -d)
trap 'rm -rf "$render_dir"' EXIT

if ! "$repo/quadronegro-render.py" render --declaration "$repo/config/quadronegro/pool.json" --out "$render_dir" >/dev/null; then
	printf '%s
' "deploy-system: the pool declaration did not render; nothing was installed" >&2
	exit 1
fi

# merge_block <target> <block> <mode> - replace this repository's block inside a
# shared file, keeping every foreign line. The block carries its own BEGIN/END
# markers, so the renderer stays the single source for their text. The existing
# mode is kept: /etc/crypttab is root-only on some hosts and this script has no
# business loosening it.
merge_block() {
	begin=$(sed -n 1p -- "$2")
	end=$(sed -n '$p' -- "$2")
	if [ ! -f "$1" ]; then
		install -d -m 0755 -- "$(dirname -- "$1")"
		install -m "$3" -- "$2" "$1"
		printf '%s
' "deploy-system: $1 installed (new block)"
		changed=1
		return 0
	fi
	tmp=$render_dir/merge.block
	{
		awk -v b="$begin" -v e="$end" '$0 == b { skip = 1; next } $0 == e { skip = 0; next } skip != 1 { print }' "$1"
		cat -- "$2"
	} >"$tmp"
	if cmp -s -- "$tmp" "$1"; then
		printf '%s
' "deploy-system: $1 unchanged"
		return 0
	fi
	keep=$(stat -c '%a' -- "$1")
	if [ -n "$keep" ]; then
		install -m "$keep" -- "$tmp" "$1"
	else
		install -m "$3" -- "$tmp" "$1"
	fi
	printf '%s
' "deploy-system: $1 installed"
	changed=1
	return 0
}

tab=$(printf '	')
while IFS="$tab" read -r kind mode target source; do
	case $kind in
		file) install_file "$render_dir/$source" "$target" "$mode" ;;
		block) merge_block "$target" "$render_dir/$source" "$mode" ;;
		*)
			printf '%s
' "deploy-system: unexpected plan entry '$kind' for $target" >&2
			exit 1
			;;
	esac
done <"$render_dir/plan.tsv"

# The two executors are systemd's own, which is the point of rendering rather
# than running commands: sysusers creates the identities, tmpfiles creates the
# linger markers. Both are idempotent, and both are skipped while the
# declaration holds no payload users.
if grep -q '^u! ' -- "$render_dir/files/etc/sysusers.d/quadronegro-users.conf" 2>/dev/null; then
	systemd-sysusers
	systemd-tmpfiles --create /etc/tmpfiles.d/quadronegro-linger.conf
fi

# Quadlet regenerates the service on daemon-reload; without it a changed unit
# keeps running the old ExecStart. The rendered units are plain ones, so this is
# what makes a changed mount unit or drop-in take effect.
if [ "$changed" -eq 1 ]; then
	systemctl daemon-reload
fi

if [ "$start_probe" -eq 1 ]; then
	if ! systemctl enable --now globalping-probe.service; then
		printf '%s
' "deploy-system: globalping-probe.service did not start (podman logs globalping-probe)" >&2
		exit 1
	fi
fi

# Instructions, not actions: the pool is a state machine and the deploy is not
# the operator. "parked" is the safe state and the one worth enabling.
printf '%s
' "deploy-system: pool installed. Next steps, in the operator's hands:"
printf '%s
' "  systemctl start quadronegro-pool.target      # unlock, mount, writers reach the pool"
printf '%s
' "  systemctl enable quadronegro-parked.target   # boot into the parked state (conflicts with the pool)"
printf '%s
' "  ./quadronegro-render.py plan               # the same list, rendered but not installed"

unset uid repo changed start_probe tab keep tmp begin end
unset probe_src probe_env_src probe_unit probe_env
