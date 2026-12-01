---
id: d267
type: module-design
status: active
title: "d267 — an exit store that admits nobody boots, warns and refuses every peer"
parent: estige
depends-on: [d132, d236]
references: [d084, d106, d133, d171]
tags: ["estige", "v5", "key-store", "boot", "fail-closed"]
---

# d267 — an exit store that admits nobody

`exit.json` with an empty `relays` array is a store that admits nobody, and the
exit now boots on it: it warns once, serves the funnel, and refuses every peer
with the camouflage 404. `loadExitStore` used to refuse that file at startup,
and d132's fail-closed list said so ("an exit that admits nobody is refused, not
started"). That entry is the one item in the list that bought no safety, and it
blocked two ordinary operational states.

## Why the refusal added nothing

Refusing to start and starting with an empty trust set are **the same closed
posture**. Zero admitted relays cannot admit a peer: every request reaches
admission, fails, and gets the byte-identical 404 (VPN-R34/d236). The list's own
preference — "disruptive, never insecure" — describes an entry that is only
disruptive, because there is no open state to fall into.

The runtime already carried the empty set. d236 budgets the `seen_hosts` hint
"whether the trusted set is empty or not", which is what an unpinned peer
produces anyway; only the loader disagreed with the runtime.

## The two states it blocked

**Staging.** Funnel, DNS, certificate, `-status-listen`, journald and "does the
camouflage 404 answer" are verified before a relay key exists. The refusal forced
a placeholder row, and a placeholder is not inert: `public` must be a
well-formed self-signed Ed25519 certificate, so the row that satisfies the
loader is a minted identity **the exit then actually admits**. Staging an exit
required granting access to somebody.

**Revocation.** Deleting a compromised relay's row from a single-relay store
leaves zero rows, so dropping the pin — the correct reaction to a leaked key —
left the exit unable to restart until the replacement key existed.

## What the exit does instead

- Boots and logs one `sevWarn` line: no admitted relay, every peer refused until
  `exit.json` names one.
- `/status` reports `relays` (the admitted row count, the number `estige key
  check` prints). An idle exit and a closed exit both list zero sessions, so
  the count is what tells them apart after the boot line has scrolled away
  (d106's vocabulary; the credential has no field there).
- `estige key check` exits 0 with `exit: 0 admitted relay(s)`. Boot and the
  pre-enable gate stay in agreement (d236's rule for `check.go`).
- A peer that knocks while the store admits nobody is refused with the same 404
  and yields the bounded `seen_hosts` hint naming the identity to pin — so the
  running empty exit tells the operator which row to add.

## What stays refused

Everything else in the loader: no identity, no parseable file, over-open
permissions, an unknown field, a bad `public`, more than `maxStorePeers` rows,
staged rows under one name with disagreeing `egress`. `relay.json` still refuses
an empty `exit` array: a relay pins one exit, the first row is the only row
order that is special (`selectExit` reads `Exits[0]`), and an unpinned relay has
no self-diagnosing state to offer in exchange.

## Alternatives rejected

- **An opt-in flag** (`-allow-empty-exit`): a switch that permits a closed state
  re-creates the forcing function it replaces, and the operator who needs the
  state is the one who has not read the flag table yet.
- **Relaxing the relay side in the same change**: no staging value, and it needs
  a new rule for "no default pin".
- **Silence**: the closed exit looks healthy to a scanner (funnel up, 404s
  everywhere), so the warning and the count are the whole point of allowing it.

## Consequences

- An exit can serve nobody while its deployment checks pass. The boot line and
  `/status`'s `relays` are the only places that say so.
- Staging to production is one restart after adding the row; no key material and
  no store path change.
- A dashboard that reads `/status` should alert on `armed && relays == 0` for
  longer than a staging window — stated here as guidance, not enforced in code.
