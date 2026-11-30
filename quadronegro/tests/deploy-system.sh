#!/bin/sh
# tests/deploy-system/run.sh - the system deploy and its renderer, on a staging prefix.
#
# The real deploy-system.sh writes to /etc and /usr/local/libexec; this harness
# injects the renderer's --prefix instead, so the same code path fills a scratch
# tree, and puts fakes for systemctl / podman / systemd-sysusers /
# systemd-tmpfiles on PATH. No root, no systemd, no podman, no disk: everything
# else (rendering, merging, drift detection, the plans) is real.
#
# The staged copy sits next to symlinks to the repository's config/ and renderer,
# so the script's own $0-based repository resolution is exercised rather than
# replaced.
#
# shellcheck disable=SC2016,SC2312
# SC2016: the assertions look for a literal $name inside the rendered script, and
# one sed pattern quotes a literal $uid on purpose.
# SC2312: every check takes a command substitution as its third argument; that is
# the helper's shape, and a wrong count still fails the check.
#
# Usage: sh tests/deploy-system/run.sh

set -u

repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
root=$work/root
log=$work/log
stage_dir=$work/stage
mkdir -p "$stage_dir" "$work/bin" "$root/etc"
ln -s "$repo/config" "$stage_dir/config"
ln -s "$repo/quadronegro-render.py" "$stage_dir/quadronegro-render.py"
export FAKE_LOG="$log"
: >"$log"

fails=0
ok() { printf 'ok   %s\n' "$1"; }
fail() {
	printf 'FAIL %s\n' "$1"
	fails=$((fails + 1))
}
check() { # check <name> <want> <got>
	if [ "$2" = "$3" ]; then ok "$1"; else fail "$1: want [$2] got [$3]"; fi
}
check_file_has() { # check_file_has <name> <needle> <file>
	if grep -qF -- "$2" "$3" 2>/dev/null; then ok "$1"; else fail "$1: no [$2] in $3"; fi
}
check_file_lacks() { # check_file_lacks <name> <needle> <file>
	if grep -qF -- "$2" "$3" 2>/dev/null; then fail "$1: unexpected [$2] in $3"; else ok "$1"; fi
}
count_matching() { # count_matching <needle> <file>
	found=$(grep -cF -- "$1" "$2" 2>/dev/null)
	if [ -z "$found" ]; then found=0; fi
	printf '%s' "$found"
}

# ---- fakes ------------------------------------------------------------------
cat >"$work/bin/systemctl" <<'FAKE'
#!/bin/sh
printf 'systemctl %s\n' "$*" >> "$FAKE_LOG"
exit 0
FAKE
cat >"$work/bin/podman" <<'FAKE'
#!/bin/sh
printf 'podman %s\n' "$*" >> "$FAKE_LOG"
if [ "$1" = container ] && [ "$2" = exists ]; then
	exit 1
fi
exit 0
FAKE
cat >"$work/bin/systemd-sysusers" <<'FAKE'
#!/bin/sh
printf 'systemd-sysusers %s\n' "$*" >> "$FAKE_LOG"
exit 0
FAKE
cat >"$work/bin/systemd-tmpfiles" <<'FAKE'
#!/bin/sh
printf 'systemd-tmpfiles %s\n' "$*" >> "$FAKE_LOG"
exit 0
FAKE
chmod 755 "$work"/bin/*

# ---- the staged copy --------------------------------------------------------
# Three rewrites only: the two probe paths move under $root, the render line
# gains --prefix, and the root guard is neutralised (the unmodified script is
# what the guard test runs).
stage() { # stage <declaration> <output>
	sed -e "s#/etc/containers/systemd#$root/etc/containers/systemd#g" \
		-e "s#/etc/globalping-probe#$root/etc/globalping-probe#g" \
		-e 's/^if \[ "\$uid" -ne 0 \]; then/if false; then/' \
		-e "s|--declaration \"\$repo/config/quadronegro/pool.json\"|--declaration \"$1\" --prefix \"$root\"|" \
		"$repo/deploy-system.sh" >"$2"
	chmod 755 "$2"
}

stage "$repo/config/quadronegro/pool.json" "$stage_dir/deploy.sh"
check 'the harness injects --prefix' 1 "$(count_matching '--prefix' "$stage_dir/deploy.sh")"

run() { # run <script> <output>; echoes rc
	: >"$log"
	PATH="$work/bin:$PATH" sh "$1" >"$2" 2>&1
	printf '%s' "$?"
}

# ---- 1. the guard ----------------------------------------------------------
uid=$(id -u)
if [ "$uid" -ne 0 ]; then
	rc=$(run "$repo/deploy-system.sh" "$work/guard.out")
	check 'non-root refuses' 1 "$rc"
	check_file_has 'the refusal says how to run it' 'run as root' "$work/guard.out"
	if [ -f "$root/etc/systemd/system/var-mnt-quadronegro.mount" ]; then
		fail 'the refusal must not install anything'
	else
		ok 'the refusal touches nothing'
	fi
else
	printf 'skip %s\n' 'guard: this harness is running as root'
fi

# ---- 2. a declaration that does not render ---------------------------------
sed 's/09e568da-76c4-4dd9-8198-9be1c36aa223/zzz/' "$repo/config/quadronegro/pool.json" >"$work/bad.json"
stage "$work/bad.json" "$stage_dir/deploy-bad.sh"
rc=$(run "$stage_dir/deploy-bad.sh" "$work/bad.out")
check 'a bad declaration fails the deploy' 1 "$rc"
check_file_has 'the failure names the source' 'pool declaration did not render' "$work/bad.out"
if [ -f "$root/etc/systemd/system/var-mnt-quadronegro.mount" ]; then
	fail 'a failed render must not leave a half-installed unit'
else
	ok 'a failed render installs nothing'
fi

# ---- 3. the fresh install --------------------------------------------------
# A foreign line first: the merge has to keep it on a file that already exists.
printf '%s\n' '# host line, not ours' 'cryptdata UUID=11111111-2222-3333-4444-555555555555 none luks' >"$root/etc/crypttab"
rc=$(run "$stage_dir/deploy.sh" "$work/first.out")
check 'the fresh deploy succeeds' 0 "$rc"
mount_unit=$root/etc/systemd/system/var-mnt-quadronegro.mount
check_file_has 'the mount unit names the filesystem UUID' 'What=/dev/disk/by-uuid/a95e1c63-2126-4d6c-b682-7dfbc2d1b631' "$mount_unit"
check_file_has 'the mount unit names the mount point' 'Where=/var/mnt/quadronegro' "$mount_unit"
check 'the mount waits on the mapper device, not on who unlocked it' 3 "$(count_matching 'BindsTo=dev-mapper-luks\x2d' "$mount_unit")"
service_edges=$(grep -c '^[A-Za-z]*=systemd-cryptsetup@' "$mount_unit")
check 'no mount edge names the unlock service' 0 "$service_edges"
dropins=$(find "$root/etc/systemd/system" -name quadronegro.conf -path '*cryptsetup*' -exec cat {} +)
check 'an unlock unit stands down when the mapper is open' 3 "$(printf '%s\n' "$dropins" | grep -c '^ConditionPathExists=!/dev/mapper/luks-')"
check 'every member gets a timeout drop-in' 3 "$(find "$root/etc/systemd/system" -name 'quadronegro.conf' -path '*cryptsetup*' | wc -l | tr -d ' ')"
park=$root/usr/local/libexec/quadronegro-park
check_file_has 'the close pass is installed' 'cryptsetup close "$name"' "$park"
if [ -x "$park" ]; then ok 'the close pass is executable'; else fail 'the close pass is not executable'; fi
if sh -n "$park"; then ok 'the close pass is valid sh'; else fail 'the close pass is not valid sh'; fi

inhibit=$root/etc/systemd/system/quadronegro-inhibit.service
check_file_has 'the inhibitor blocks rather than warns' '--mode=block' "$inhibit"
check_file_has 'the inhibitor names itself in the dialog' '--who=quadronegro' "$inhibit"
check 'the inhibitor lives exactly as long as the mount' 1 "$(count_matching 'BindsTo=var-mnt-quadronegro.mount' "$inhibit")"
check 'the inhibitor is pulled by the state, never enabled' 0 "$(grep -c '^\[Install\]' "$inhibit")"
check_file_has 'the pool target is what pulls it' 'Wants=quadronegro-inhibit.service' "$root/etc/systemd/system/quadronegro-pool.target"
check_file_has 'a failed close pass fails the park transition' 'Requires=quadronegro-park.service' "$root/etc/systemd/system/quadronegro-parked.target"
check 'the close pass names every member twice (close, then verify)' 2 "$(count_matching 'luks-3ddf2a7e-ca8a-42a7-be96-27cbdf1ca49b' "$park")"
check 'crypttab carries the three members' 3 "$(grep -c '^luks-.*UUID=.*none  noauto$' "$root/etc/crypttab")"
check_file_has 'crypttab keeps the host line' 'cryptdata UUID=1111' "$root/etc/crypttab"
check 'the block markers appear once' 1 "$(count_matching '# BEGIN quadronegro block' "$root/etc/crypttab")"
check 'one daemon-reload after the install' 1 "$(count_matching 'systemctl daemon-reload' "$log")"
check_file_has 'the probe is still enabled and started' 'systemctl enable --now globalping-probe.service' "$log"
check_file_has 'the next steps are printed, not taken' 'enable quadronegro-parked.target' "$work/first.out"
check_file_lacks 'the deploy never starts the pool' 'systemctl start quadronegro-pool' "$log"
cp "$root/etc/crypttab" "$work/crypttab.first"
cp "$mount_unit" "$work/mount.first"

# ---- 4. re-deploy is an install, and a quiet one ---------------------------
rc=$(run "$stage_dir/deploy.sh" "$work/second.out")
check 'the re-deploy succeeds' 0 "$rc"
reported=$(grep -c '^deploy-system: .* installed$' "$work/second.out")
if [ -z "$reported" ]; then reported=0; fi
check 'nothing is reported installed' 0 "$reported"
check 'no daemon-reload when nothing changed' 0 "$(count_matching 'daemon-reload' "$log")"
check 'the probe is enabled again anyway' 1 "$(count_matching 'enable --now globalping-probe.service' "$log")"
if cmp -s "$work/crypttab.first" "$root/etc/crypttab"; then ok 'crypttab is byte-identical'; else fail 'crypttab drifted on a no-op run'; fi

# ---- 5. drift is corrected, foreign content survives ----------------------
printf '%s\n' 'garbage' >"$mount_unit"
sed -i 's/09e568da-76c4-4dd9-8198-9be1c36aa223/deadbeef-0000-0000-0000-000000000000/' "$root/etc/crypttab"
rc=$(run "$stage_dir/deploy.sh" "$work/third.out")
check 'a drifted unit is reinstalled' 0 "$rc"
if cmp -s "$work/mount.first" "$mount_unit"; then ok 'the mount unit is back to the rendered form'; else fail 'the mount unit was not restored'; fi
check_file_has 'the crypttab block is back' '09e568da-76c4-4dd9-8198-9be1c36aa223' "$root/etc/crypttab"
check_file_lacks 'the tampered line is gone' 'deadbeef-0000' "$root/etc/crypttab"
check 'the foreign line survived a rewrite' 1 "$(count_matching 'cryptdata UUID=1111' "$root/etc/crypttab")"
check 'the block is not duplicated' 1 "$(count_matching '# BEGIN quadronegro block' "$root/etc/crypttab")"

# ---- 6. the plan agrees with the tree ------------------------------------
plan=$(cd "$repo" && python3 quadronegro-render.py plan --prefix "$root")
check 'the plan lists every artifact' 14 "$(printf '%s\n' "$plan" | wc -l | tr -d ' ')"
check 'a converged tree plans as unchanged' 14 "$(printf '%s\n' "$plan" | grep -c '^unchanged')"

# ---- 7. payload users, and the executors that create them -----------------
python3 - "$repo/config/quadronegro/pool.json" "$work" <<'PY'
import copy, json, sys
base = json.load(open(sys.argv[1] + "/") if False else open(sys.argv[1]))
out = sys.argv[2]
user = {
    "name": "u0_a200",
    "uid": 10200,
    "home": "/var/home/u0_a200",
    "groups": ["media-ro"],
    "subid": {"start": 524288, "count": 65536},
}
def dump(name, doc):
    json.dump(doc, open(out + "/" + name, "w"), indent=2)

users = copy.deepcopy(base)
users["users"] = [user]
dump("users.json", users)

overlap = copy.deepcopy(users)
overlap["users"].append({"name": "u0_a201", "uid": 10201, "subid": {"start": 540000, "count": 65536}})
dump("overlap.json", overlap)

homed = copy.deepcopy(users)
homed["users"][0]["home"] = "/var/mnt/quadronegro/u0_a200"
dump("homed.json", homed)

renamed = copy.deepcopy(base)
renamed["mountpiont"] = renamed.pop("mountpoint")
dump("e-field.json", renamed)

hyphen = copy.deepcopy(base)
hyphen["mountpoint"] = "/var/mnt/quadro-negro"
dump("e-hyphen.json", hyphen)

nofail = copy.deepcopy(base)
nofail["filesystem"]["options"] = "defaults,nofail"
dump("e-nofail.json", nofail)

twice = copy.deepcopy(base)
twice["members"][1]["uuid"] = twice["members"][0]["uuid"]
dump("e-twice.json", twice)

fsmember = copy.deepcopy(base)
fsmember["members"][0]["uuid"] = fsmember["filesystem"]["uuid"]
dump("e-fsmember.json", fsmember)

mfield = copy.deepcopy(base)
mfield["members"][0]["timeoutStartSec"] = mfield["members"][0].pop("timeout_start_sec")
dump("e-mfield.json", mfield)
PY
stage "$work/users.json" "$stage_dir/deploy-users.sh"
rc=$(run "$stage_dir/deploy-users.sh" "$work/users.out")
check 'a declaration with users installs' 0 "$rc"
check_file_has 'sysusers gets the identity' 'u! u0_a200 10200 "workload u0_a200" /var/home/u0_a200 /usr/sbin/nologin' "$root/etc/sysusers.d/quadronegro-users.conf"
check_file_has 'the group membership is a separate line' 'm u0_a200 media-ro' "$root/etc/sysusers.d/quadronegro-users.conf"
check_file_has 'subuid gets the range' 'u0_a200:524288:65536' "$root/etc/subuid"
check_file_has 'subgid gets the same range' 'u0_a200:524288:65536' "$root/etc/subgid"
check_file_has 'linger is a tmpfiles marker, not a loginctl call' 'f /var/lib/systemd/linger/u0_a200 0644 root root -' "$root/etc/tmpfiles.d/quadronegro-linger.conf"
check_file_has 'sysusers is executed when identities exist' 'systemd-sysusers' "$log"
check_file_has 'tmpfiles is executed for the linger marker' 'systemd-tmpfiles --create' "$log"

# ---- 8. the declaration validator ----------------------------------------
rejects() { # rejects <name> <declaration> <expected message>
	out=$work/reject.out
	if (cd "$repo" && python3 quadronegro-render.py plan --declaration "$2" >/dev/null 2>"$out"); then
		fail "$1: rendered, but should have been rejected"
	else
		if grep -qF -- "$3" "$out"; then ok "$1"; else fail "$1: message was [$(cat "$out")]"; fi
	fi
}
rejects 'a renamed field is an error, not a warning' "$work/e-field.json" 'unknown field(s) mountpiont'
rejects 'a hyphenated mount point is refused' "$work/e-hyphen.json" 'hyphen-free'
rejects 'nofail is refused' "$work/e-nofail.json" 'nofail is not allowed'
rejects 'a duplicated member is refused' "$work/e-twice.json" 'appears twice'
rejects 'the filesystem UUID is not a member' "$work/e-fsmember.json" 'is the filesystem UUID'
rejects 'an unknown member field is refused' "$work/e-mfield.json" 'unknown field(s) timeoutStartSec'
rejects 'overlapping subid ranges are refused' "$work/overlap.json" 'overlaps'
rejects 'a home on the pool is refused' "$work/homed.json" 'the pool is never a home'

printf '\n'
if [ "$fails" -eq 0 ]; then
	printf '%s\n' 'all system deploy checks passed'
	exit 0
fi
printf '%s check(s) failed\n' "$fails"
exit 1
