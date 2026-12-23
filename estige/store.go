// store.go — the v5 role stores, the whole config surface (d236).
//
// WHY the helpers are read only here: one parser owns the store grammar, so
// boot and validation cannot disagree about what a trusted entry means, and
// the credential has exactly one home (VPN-R32). Nothing secret is left in the
// environment: the store carries the identity, the pairing and the policy, and
// env keeps only non-secret runtime knobs (d132/d236).
package main

import (
	"bytes"
	"crypto"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// storeRoot resolves the store directory a role reads. The error is returned
// rather than folded into an empty path: an unresolvable root ($HOME and
// XDG_DATA_HOME both unset) is the cause of a failed boot, and a bare
// "store : stat :" hides the step that owns it (d045's cause-chain rule).
func storeRoot() (string, error) {
	return resolveStoreDir("")
}

const (
	storeDirPerm   os.FileMode = 0o700
	storePrivPerm  os.FileMode = 0o600
	maxStorePeers              = 32
	maxStagedNames             = 2
)

type storeKeyEntry struct {
	Name   string            `json:"name"`
	Public string            `json:"public"`
	Cert   *x509.Certificate `json:"-"`
}

// relayExitEntry is one pinned peer, and the endpoint it lives at travels with
// it: one relay.json pins the exits it may dial, wherever they answer (d268).
// Endpoint keeps parseStoreEndpoint's normalized spelling so the staged
// comparison and the dialed URL are one value, not two spellings of it (d090).
type relayExitEntry struct {
	storeKeyEntry
	Endpoint string `json:"endpoint"`
}

// relayPeerEntry is one admitted relay principal: the certificate it proves
// with, and the egress table that narrows what it may reach (d078).
type relayPeerEntry struct {
	storeKeyEntry
	// Egress narrows this principal's target set (d078). Absent means the
	// relay.json-level table applies, which is what a store without per-relay
	// policy has always meant.
	Egress *egressConfig `json:"egress,omitempty"`
}

// relayStore is the relay role's whole store: this host's identity plus the
// exits it may dial. The store IS the arming fact — no store, no listener
// (docs/d084's kill-switch law) — so it is loaded once, at boot.
type relayStore struct {
	Root      string
	Principal string
	Private   crypto.Signer
	SelfDER   []byte
	// Exits is the pinned peer set. A row is endpoint ↔ principal ↔
	// certificate, so the URL cannot desync from the key it was provisioned
	// with (d132), and two exits at different URLs are two rows (d268).
	Exits []relayExitEntry
}

// exitStore is the exit role's whole store: this host's identity, the relays
// it admits, and the egress policy it serves them under. Same arming rule as
// relayStore — a missing or unparseable file refuses at boot rather than
// binding a port that can only refuse.
type exitStore struct {
	Root      string
	Principal string
	Private   crypto.Signer
	SelfDER   []byte
	Relays    []relayPeerEntry
	// Egress is the process policy (VPN-R38). Zero means the requirement's
	// defaults — a store that says nothing about egress configures nothing.
	Egress egressConfig
}

// loadRelayStore reads the relay role: one host identity, the peers it may dial
// and the exit certificates it expects. Two rows may share a name — the
// staged-rotation overlap (d133) — and any of them verifies.
func loadRelayStore(root string) (*relayStore, error) {
	principal, priv, selfDER, err := loadStoreIdentity(root)
	if err != nil {
		return nil, err
	}
	var file struct {
		Exit []relayExitEntry `json:"exit"`
	}
	if err := readStoreJSON(root, "relay.json", &file); err != nil {
		return nil, err
	}
	if len(file.Exit) == 0 {
		return nil, errors.New("relay.json names no exit")
	}
	if len(file.Exit) > maxStorePeers {
		return nil, fmt.Errorf("relay.json has %d exits, cap %d", len(file.Exit), maxStorePeers)
	}
	for i := range file.Exit {
		entry := &file.Exit[i]
		if err := validPrincipal(entry.Name); err != nil {
			return nil, fmt.Errorf("relay.json exit[%d]: %w", i, err)
		}
		endpoint, err := parseStoreEndpoint(entry.Endpoint)
		if err != nil {
			return nil, fmt.Errorf("relay.json exit[%d]: %w", i, err)
		}
		entry.Endpoint = endpoint.String()
		cert, _, err := parseCertField([]string{entry.Public})
		if err != nil {
			return nil, fmt.Errorf("relay.json exit[%d]: %w", i, err)
		}
		entry.Cert = cert
	}
	if err := checkStagedNames(len(file.Exit), func(i int) string { return file.Exit[i].Name }); err != nil {
		return nil, fmt.Errorf("relay.json: %w", err)
	}
	if err := checkStagedEndpoints(file.Exit); err != nil {
		return nil, fmt.Errorf("relay.json: %w", err)
	}
	return &relayStore{
		Root: root, Principal: principal, Private: priv, SelfDER: selfDER,
		Exits: file.Exit,
	}, nil
}

// loadExitStore reads the exit role: one host identity, the admitted relays
// and the egress policy beside them.
func loadExitStore(root string) (*exitStore, error) {
	principal, priv, selfDER, err := loadStoreIdentity(root)
	if err != nil {
		return nil, err
	}
	var file struct {
		Relays []struct {
			storeKeyEntry
			Egress json.RawMessage `json:"egress"`
		} `json:"relays"`
		Egress json.RawMessage `json:"egress"`
	}
	if err := readStoreJSON(root, "exit.json", &file); err != nil {
		return nil, err
	}
	// No row is a closed posture, not a broken store: zero admitted relays can
	// admit nobody, so the exit starts, refuses every peer and says so (d267).
	// Requiring a row made staging and revocation grant access first, because the
	// only row that satisfies this loader admits the identity it names.

	if len(file.Relays) > maxStorePeers {
		return nil, fmt.Errorf("exit.json has %d relays, cap %d", len(file.Relays), maxStorePeers)
	}
	relays := make([]relayPeerEntry, 0, len(file.Relays))
	for i := range file.Relays {
		raw := &file.Relays[i]
		if err := validPrincipal(raw.Name); err != nil {
			return nil, fmt.Errorf("exit.json relays[%d]: %w", i, err)
		}
		cert, _, err := parseCertField([]string{raw.Public})
		if err != nil {
			return nil, fmt.Errorf("exit.json relays[%d]: %w", i, err)
		}
		var entry relayPeerEntry
		entry.Name = raw.Name
		entry.Public = raw.Public
		entry.Cert = cert
		if len(raw.Egress) > 0 {
			cfg, err := parseEgressConfig(string(raw.Egress), fmt.Sprintf("exit.json relays[%d].egress", i))
			if err != nil {
				return nil, err
			}
			entry.Egress = &cfg
		}
		relays = append(relays, entry)
	}
	if err := checkStagedNames(len(relays), func(i int) string { return relays[i].Name }); err != nil {
		return nil, fmt.Errorf("exit.json: %w", err)
	}
	if err := checkStagedEgress(relays); err != nil {
		return nil, fmt.Errorf("exit.json: %w", err)
	}
	var policy egressConfig
	if len(file.Egress) > 0 {
		policy, err = parseEgressConfig(string(file.Egress), "exit.json egress")
		if err != nil {
			return nil, err
		}
	}
	return &exitStore{
		Root: root, Principal: principal, Private: priv, SelfDER: selfDER,
		Relays: relays, Egress: policy,
	}, nil
}

// selectExit resolves the peer to dial: the named exit, or the first row when
// no name is given, together with every certificate its rows pin for that name
// — a staged rotation overlaps two rows and either may be presented (d133) —
// and the endpoint that name answers at. An empty name means the store's first
// row, which is the only place row order is special (d236/d268).
func (s *relayStore) selectExit(name string) (string, []*x509.Certificate, string, error) {
	if name == "" {
		name = s.Exits[0].Name
	}
	var certs []*x509.Certificate
	var endpoint string
	for _, row := range s.Exits {
		if row.Name != name {
			continue
		}
		if len(certs) == 0 {
			// Staged rows agree on the endpoint (checkStagedEndpoints).
			endpoint = row.Endpoint
		}
		certs = append(certs, row.Cert)
	}
	if len(certs) == 0 {
		return "", nil, "", fmt.Errorf("relay.json pins no exit named %q", name)
	}
	return name, certs, endpoint, nil
}

// parseStoreEndpoint normalizes the store's dial URL the way the env spelling
// was normalized once: the URL's honest wire form is accepted (http/https/ws/
// wss) and becomes the canonical ws/wss every carrier branches on. A cleartext
// URL is a degraded posture the operator must state at boot (-insecure-exit),
// and userinfo is refused because a credential has no second home (VPN-R32).
func parseStoreEndpoint(raw string) (*url.URL, error) {
	if raw == "" {
		return nil, errors.New("endpoint is empty")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("endpoint: %w", err)
	}
	switch u.Scheme {
	case schemeHTTP, schemeWS:
		u.Scheme = schemeWS
	case schemeHTTPS, schemeWSS:
		u.Scheme = schemeWSS
	default:
		return nil, fmt.Errorf("endpoint must be http://, https://, ws:// or wss://, got %q", u.Scheme)
	}
	if u.Host == "" || u.Path == "" {
		return nil, errors.New("endpoint must include host and path (d073 §7)")
	}
	if u.User != nil {
		return nil, errors.New("endpoint must not carry credentials; the store holds the identity (VPN-R32)")
	}
	return u, nil
}

func checkStagedNames(n int, name func(int) string) error {
	counts := make(map[string]int, n)
	for i := range n {
		counts[name(i)]++
		if counts[name(i)] > maxStagedNames {
			return fmt.Errorf("%s has more than %d entries", name(i), maxStagedNames)
		}
	}
	return nil
}

// checkStagedEgress refuses a staged pair whose egress tables disagree.
// Admission trusts every row under one name, but a principal has ONE policy
// (a session is admitted by either certificate and then runs under one table),
// so two spellings of that table would make row order decide policy. Rows that
// say the same thing are accepted; rows that differ are a config error, not a
// merge (d132's preference: disruptive, never insecure).
func checkStagedEgress(relays []relayPeerEntry) error {
	byName := make(map[string]*egressConfig, len(relays))
	for i := range relays {
		first, staged := byName[relays[i].Name]
		if !staged {
			byName[relays[i].Name] = relays[i].Egress
			continue
		}
		if !sameEgress(first, relays[i].Egress) {
			return fmt.Errorf("%s has staged rows with different egress: one principal runs under one policy", relays[i].Name)
		}
	}
	return nil
}

// checkStagedEndpoints refuses a staged rotation whose rows name different
// endpoints: one principal answers at one URL, and letting row order pick the
// dial target is the one thing order must never decide (d268).
func checkStagedEndpoints(relays []relayExitEntry) error {
	byName := make(map[string]string, len(relays))
	for i := range relays {
		first, staged := byName[relays[i].Name]
		if !staged {
			byName[relays[i].Name] = relays[i].Endpoint
			continue
		}
		if first != relays[i].Endpoint {
			return fmt.Errorf("%s has staged rows with different endpoints: one principal answers at one URL", relays[i].Name)
		}
	}
	return nil
}

// stagedRotationNames lists the peers a store pins twice — the rotation overlap
// (d133) — so boot and `key check` can name the peers that accept more than one
// certificate (d268).
func stagedRotationNames(relays []relayExitEntry) []string {
	counts := make(map[string]int, len(relays))
	var names []string
	for i := range relays {
		counts[relays[i].Name]++
		if counts[relays[i].Name] == maxStagedNames {
			names = append(names, relays[i].Name)
		}
	}
	return names
}

// sameCidrSet and samePortSet compare two lists as sets: a rotation that
// restates the same policy in another order is not a difference.
func sameCidrSet(a, b []string) bool {
	left, right := slices.Clone(a), slices.Clone(b)
	slices.Sort(left)
	slices.Sort(right)
	return slices.Equal(left, right)
}

func samePortSet(a, b []uint16) bool {
	left, right := slices.Clone(a), slices.Clone(b)
	slices.Sort(left)
	slices.Sort(right)
	return slices.Equal(left, right)
}

// sameEgress compares two optional tables by meaning, not spelling.
func sameEgress(a, b *egressConfig) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	if a.RefuseIPLiterals != b.RefuseIPLiterals {
		return false
	}
	return sameCidrSet(a.DenyCidrs, b.DenyCidrs) &&
		sameCidrSet(a.AdditionalAllowedCidrs, b.AdditionalAllowedCidrs) &&
		samePortSet(a.Ports, b.Ports)
}

// checkedStorePath stats a store path without following symlinks and enforces
// its type and permission ceiling: a symlink inside a 0700 store would point
// key material or policy outside the store's permission boundary (d236).
func checkedStorePath(path string, dir bool, maxPerm os.FileMode) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s is a symlink", path)
	}
	kind := "file"
	if dir {
		kind = "directory"
	}
	if info.IsDir() != dir {
		return fmt.Errorf("%s is not a %s", path, kind)
	}
	if info.Mode().Perm()&^maxPerm != 0 {
		return fmt.Errorf("%s has mode %04o, want at most %04o", path, info.Mode().Perm(), maxPerm)
	}
	return nil
}

func readStoreJSON(root, name string, out any) error {
	path := filepath.Join(root, name)
	if err := checkedStorePath(path, false, storePrivPerm); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return fmt.Errorf("%s has trailing content", path)
	}
	return nil
}

func loadStoreIdentity(root string) (string, crypto.Signer, []byte, error) {
	if err := checkedStorePath(root, true, storeDirPerm); err != nil {
		return "", nil, nil, fmt.Errorf("store %s: %w", root, err)
	}
	prvDir := filepath.Join(root, "prv")
	if err := checkedStorePath(prvDir, true, storeDirPerm); err != nil {
		return "", nil, nil, fmt.Errorf("%s: %w", prvDir, err)
	}
	entries, err := os.ReadDir(prvDir)
	if err != nil {
		return "", nil, nil, fmt.Errorf("%s: %w", prvDir, err)
	}
	var keyPath string
	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 || !entry.Type().IsRegular() || filepath.Ext(entry.Name()) != ".der" {
			continue
		}
		if keyPath != "" {
			return "", nil, nil, fmt.Errorf("%s holds more than one host key", prvDir)
		}
		keyPath = filepath.Join(prvDir, entry.Name())
	}
	if keyPath == "" {
		return "", nil, nil, fmt.Errorf("%s holds no host key", prvDir)
	}
	if err := checkedStorePath(keyPath, false, storePrivPerm); err != nil {
		return "", nil, nil, err
	}
	der, err := os.ReadFile(keyPath)
	if err != nil {
		return "", nil, nil, err
	}
	priv, err := parseHostKey(der)
	if err != nil {
		return "", nil, nil, fmt.Errorf("%s: %w", keyPath, err)
	}
	principal := strings.TrimSuffix(filepath.Base(keyPath), ".der")
	if err := validPrincipal(principal); err != nil {
		return "", nil, nil, fmt.Errorf("%s: %w", keyPath, err)
	}
	certPath := filepath.Join(prvDir, principal+keygenCertSuffix)
	if err := checkedStorePath(certPath, false, storePrivPerm); err != nil {
		return "", nil, nil, err
	}
	certDER, err := os.ReadFile(certPath)
	if err != nil {
		return "", nil, nil, fmt.Errorf("%s: %w", certPath, err)
	}
	cert, err := parsePrincipalCertificate(certDER)
	if err != nil {
		return "", nil, nil, fmt.Errorf("%s: %w", certPath, err)
	}
	// WHY SPKI bytes over a typed comparison: the key type is open (d284), so
	// the one rule that works for both is that the certificate carries exactly
	// the key file's public half, however that half is encoded.
	keySPKI, err := x509.MarshalPKIXPublicKey(priv.Public())
	if err != nil {
		return "", nil, nil, fmt.Errorf("%s: %w", keyPath, err)
	}
	certSPKI, err := x509.MarshalPKIXPublicKey(cert.PublicKey)
	if err != nil {
		return "", nil, nil, fmt.Errorf("%s: %w", certPath, err)
	}
	if !bytes.Equal(keySPKI, certSPKI) {
		return "", nil, nil, fmt.Errorf("%s does not carry this host key", certPath)
	}
	return principal, priv, certDER, nil
}
