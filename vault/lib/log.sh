#!/bin/sh
# log.sh — structured logging for this unit, pruned from the repo's kernel.
#
# One JSON object per line on stdout: msg first, this kernel's three fields
# last, so a truncated view keeps the event (docs/d151 owns the record shape and
# the severity bands). Level filtering is the consumer's job (docs/d045, d060):
# nothing is dropped here and there is no --verbose branch.
#
# WHY a copy and not a reach upwards (docs/d113): this folder is a copy unit —
# it must work when it is the only thing copied out — so it carries the part of
# the kernel it uses. Pruned against the root file: no trace/fatal levels (no
# caller here emits them), and the writer keeps the two formats this unit's
# readers consume.
#
# Env:
#   LOG_STREAM  stdout|stderr   (default: stdout)
#   LOG_FORMAT  json|logfmt     (default: json)
#   LOG_TOOL    component name  (default: "sh")

LOG_FORMAT="${LOG_FORMAT:-json}"
LOG_STREAM="${LOG_STREAM:-stdout}"
LOG_TOOL="${LOG_TOOL:-sh}"

_log_out() {
	if [ "$LOG_STREAM" = stderr ]; then
		printf '%s\n' "$1" >&2
	else
		printf '%s\n' "$1"
	fi
}

# Unix epoch milliseconds. "%3N" is GNU coreutils-only — BusyBox and toybox
# print the literal instead of a fraction — so the result is validated and a
# whole-second value widened: a coarser clock is survivable, two units in one
# stream are not.
_log_ts() {
	_log_now=$(date +%s%3N 2>/dev/null)
	case "$_log_now" in
		'' | *[!0-9]*) echo "$(($(date +%s) * 1000))" ;;
		*) echo "$_log_now" ;;
	esac
}

# log_json_escape string — escape for a JSON string literal (no surrounding
# quotes). awk joins records with a literal \n so multi-line values survive.
log_json_escape() {
	printf '%s' "$1" | awk 'BEGIN { ORS = "" }
	{
		gsub(/\\/, "\\\\")
		gsub(/"/, "\\\"")
		gsub(/\t/, "\\t")
		gsub(/\r/, "\\r")
		if (NR > 1) printf "\\n"
		print
	}'
}

# OpenTelemetry SeverityNumber per level (docs/d151). 0 is the spec's
# "unspecified" and is the unreachable fallback: every caller is one of the
# level functions below.
_log_severity() {
	case "$1" in
		debug) echo 5 ;;
		info) echo 9 ;;
		warn) echo 13 ;;
		error) echo 17 ;;
		*) echo 0 ;;
	esac
}

# log_emit LEVEL MSG [key=value ...] — the single choke point.
log_emit() {
	_l_level="$1"
	shift
	_l_msg="$1"
	shift
	_l_sev=$(_log_severity "$_l_level")

	_l_fields=""
	for _l_kv in "$@"; do
		case "$_l_kv" in *=*) ;; *) continue ;; esac
		_l_k="${_l_kv%%=*}"
		_l_v="${_l_kv#*=}"
		_l_fields="$_l_fields,\"$_l_k\":\"$(log_json_escape "$_l_v")\""
	done

	case "$LOG_FORMAT" in
		logfmt)
			_l_kvout=""
			for _l_kv in "$@"; do
				case "$_l_kv" in *=*) ;; *) continue ;; esac
				_l_k="${_l_kv%%=*}"
				_l_v="${_l_kv#*=}"
				case "$_l_v" in
					*['" 	']* | '') _l_kvout="$_l_kvout $_l_k=\"$_l_v\"" ;;
					*) _l_kvout="$_l_kvout $_l_k=$_l_v" ;;
				esac
			done
			_log_out "msg=\"$_l_msg\"$_l_kvout ts=$(_log_ts) severityNumber=$_l_sev tool=$LOG_TOOL"
			;;
		*)
			_log_out "{\"msg\":\"$(log_json_escape "$_l_msg")\"$_l_fields,\"ts\":$(_log_ts),\"severityNumber\":$_l_sev,\"tool\":\"$LOG_TOOL\"}"
			;;
	esac
}

log_debug() { log_emit debug "$@"; }
log_info() { log_emit info "$@"; }
log_warn() { log_emit warn "$@"; }
log_error() { log_emit error "$@"; }

# log_die EXIT_CODE MSG [key=value ...] — log at error level, then exit.
log_die() {
	_d_code="$1"
	shift
	log_error "$@"
	exit "$_d_code"
}
