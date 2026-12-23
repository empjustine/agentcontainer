package main

import (
	"bytes"
	"crypto"
	"crypto/ed25519"
	"crypto/x509"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type testStore struct {
	root      string
	principal string
	private   ed25519.PrivateKey
	public    string
}

func newTestStore(t *testing.T) testStore {
	t.Helper()
	root := filepath.Join(t.TempDir(), "estige")
	if err := os.MkdirAll(filepath.Join(root, "prv"), storeDirPerm); err != nil {
		t.Fatal(err)
	}
	priv := testHostKey(t)
	der, err := mintPrincipalCertificate(priv, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "prv", "exit-home.der")
	if err := writeStorePrivateFile(path, keyDER, false); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "prv", "exit-home.crt"), der, storePrivPerm); err != nil {
		t.Fatal(err)
	}
	return testStore{root: root, principal: "exit-home", private: priv, public: encodeCert(der)}
}

func (s testStore) write(t *testing.T, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(s.root, name), []byte(body), storePrivPerm); err != nil {
		t.Fatal(err)
	}
}

func TestLoadRelayStore(t *testing.T) {
	store := newTestStore(t)
	store.write(t, "relay.json", fmt.Sprintf(`{"exit":[{"endpoint":"https://exit.example:8443/vpn","name":"exit-home","public":"%s"}]}`, store.public))
	loaded, err := loadRelayStore(store.root)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Principal != "exit-home" || len(loaded.Exits) != 1 {
		t.Fatalf("store = %+v", loaded)
	}
	// The row keeps the canonical spelling, so the compare and the dial agree.
	if got := loaded.Exits[0].Endpoint; got != "wss://exit.example:8443/vpn" {
		t.Fatalf("endpoint = %q, want the normalized wss form", got)
	}
	if loaded.Exits[0].Cert == nil {
		t.Fatalf("exit entry = %+v", loaded.Exits[0])
	}
	if !samePublicKey(t, loaded.Private, store.private) {
		t.Fatal("private key did not survive the load")
	}
}

// samePublicKey compares two signers by their SPKI encoding, which is the one
// spelling both accepted key types share (d284).
func samePublicKey(t *testing.T, a, b crypto.Signer) bool {
	t.Helper()
	aSPKI, err := x509.MarshalPKIXPublicKey(a.Public())
	if err != nil {
		t.Fatal(err)
	}
	bSPKI, err := x509.MarshalPKIXPublicKey(b.Public())
	if err != nil {
		t.Fatal(err)
	}
	return bytes.Equal(aSPKI, bSPKI)
}

// d268: one relay.json pins exits that answer at different endpoints, and a
// staged rotation of one peer must name one URL.
func TestLoadRelayStorePerRowEndpoints(t *testing.T) {
	store := newTestStore(t)
	store.write(t, "relay.json", fmt.Sprintf(`{"exit":[{"endpoint":"https://exit-a.example/vpn","name":"exit-home","public":"%s"},{"endpoint":"wss://exit-b.example:8443/vpn","name":"exit-far","public":"%s"}]}`, store.public, store.public))
	loaded, err := loadRelayStore(store.root)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Exits) != 2 || loaded.Exits[1].Endpoint != "wss://exit-b.example:8443/vpn" {
		t.Fatalf("rows = %+v", loaded.Exits)
	}
	name, certs, endpoint, err := loaded.selectExit("exit-far")
	if err != nil || name != "exit-far" || len(certs) != 1 || endpoint != "wss://exit-b.example:8443/vpn" {
		t.Fatalf("selectExit = %q %d %q %v", name, len(certs), endpoint, err)
	}
	if name, _, endpoint, err := loaded.selectExit(""); err != nil || name != "exit-home" || endpoint != "wss://exit-a.example/vpn" {
		t.Fatalf("default row = %q at %q, err=%v", name, endpoint, err)
	}
	if got := stagedRotationNames(loaded.Exits); len(got) != 0 {
		t.Fatalf("staged rotation = %v, want none", got)
	}
}

func TestLoadRelayStoreStagedRotation(t *testing.T) {
	store := newTestStore(t)
	staged := fmt.Sprintf(`{"exit":[{"endpoint":"wss://exit.example/vpn","name":"exit-home","public":"%s"},{"endpoint":"wss://exit.example/vpn","name":"exit-home","public":"%s"}]}`, store.public, store.public)
	store.write(t, "relay.json", staged)
	loaded, err := loadRelayStore(store.root)
	if err != nil {
		t.Fatalf("an agreeing staged pair was refused: %v", err)
	}
	if got := stagedRotationNames(loaded.Exits); len(got) != 1 || got[0] != "exit-home" {
		t.Fatalf("staged rotation = %v, want [exit-home]", got)
	}
	if summary, err := checkStore(store.root); err != nil || !strings.Contains(summary, "staged rotation: exit-home") {
		t.Fatalf("key check = %q, %v", summary, err)
	}

	// The boot line is the operator's only signal that a second pin is live, so
	// the agreeing pair must be said out loud, not merely tolerated: a peer
	// refusing the certificate it presents reads as a wrong pin otherwise.
	one := testRelayRow{endpoint: "wss://example.invalid/vpn", name: testV5Principal, public: encodeCert(testV5CertDER)}
	writeTestRelayJSONRows(t, []testRelayRow{one, one})
	logBuf := captureLog(t)
	if _, err := relayConfigFromEnv(freeLoopbackAddr(t), freeLoopbackAddr(t), "", false, false); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logBuf.String(), testV5Principal+" is in staged rotation") {
		t.Fatalf("boot did not name the staged peer:\n%s", logBuf.String())
	}
}

func TestLoadExitStoreStagedNames(t *testing.T) {
	store := newTestStore(t)
	store.write(t, "exit.json", fmt.Sprintf(`{"relays":[{"name":"relay_bazzite","public":"%s"},{"name":"relay_bazzite","public":"%s"},{"name":"relay_laptop","public":"%s"}]}`, store.public, store.public, store.public))
	loaded, err := loadExitStore(store.root)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Relays) != 3 || loaded.Relays[0].Name != "relay_bazzite" || loaded.Relays[2].Name != "relay_laptop" {
		t.Fatalf("relays = %+v", loaded.Relays)
	}
}

// d267: an exit store that admits nobody is a closed posture, not a refusal.
// The runtime already carried the empty trust set (d236 states the seen_hosts
// budget "whether the trusted set is empty or not"); the loader disagreed, so
// staging an exit needed a placeholder row — a minted identity the exit then
// actually admitted.
func TestLoadExitStoreAdmitsNobody(t *testing.T) {
	store := newTestStore(t)
	store.write(t, "exit.json", `{"relays":[],"egress":{"ports":[443]}}`)
	loaded, err := loadExitStore(store.root)
	if err != nil {
		t.Fatalf("empty admission list refused: %v", err)
	}
	if len(loaded.Relays) != 0 || len(trustFromExitStore(loaded)) != 0 {
		t.Fatalf("relays = %+v", loaded.Relays)
	}
	if len(loaded.Egress.Ports) != 1 {
		t.Fatalf("egress = %+v", loaded.Egress)
	}
	summary, err := checkStore(store.root)
	if err != nil || !strings.Contains(summary, "0 admitted relay(s)") {
		t.Fatalf("key check = %q, %v", summary, err)
	}
}

func TestStoreRefusals(t *testing.T) {
	base := newTestStore(t)
	goodRelay := fmt.Sprintf(`{"exit":[{"endpoint":"https://exit.example:8443/vpn","name":"exit-home","public":"%s"}]}`, base.public)
	cases := []struct {
		name  string
		file  string
		body  string
		setup func(*testing.T, string)
	}{
		{"unknown field", "relay.json", strings.Replace(goodRelay, "{", `{"extra":1,`, 1), nil},
		{"empty exit", "relay.json", `{"exit":[]}`, nil},
		{"bad public", "exit.json", `{"relays":[{"name":"relay_bazzite","public":"bad"}]}`, nil},
		{"missing row endpoint", "relay.json", fmt.Sprintf(`{"exit":[{"name":"exit-home","public":"%s"}]}`, base.public), nil},
		{"staged endpoints disagree", "relay.json", fmt.Sprintf(`{"exit":[{"endpoint":"wss://exit-a.example/vpn","name":"exit-home","public":"%s"},{"endpoint":"wss://exit-b.example/vpn","name":"exit-home","public":"%s"}]}`, base.public, base.public), nil},
		// d268's hard break: the top level carried the URL before it moved into
		// the row, and the strict decoder is what tells an operator so.
		{"retired top-level endpoint", "relay.json", fmt.Sprintf(`{"endpoint":"wss://exit.example/vpn","exit":[{"name":"exit-home","public":"%s"}]}`, base.public), nil},
		{"three staged", "exit.json", fmt.Sprintf(`{"relays":[{"name":"relay_bazzite","public":"%s"},{"name":"relay_bazzite","public":"%s"},{"name":"relay_bazzite","public":"%s"}]}`, base.public, base.public, base.public), nil},
		{"loose store", "relay.json", goodRelay, func(_ *testing.T, root string) { _ = os.Chmod(root, 0o755) }},
		{"loose key", "relay.json", goodRelay, func(_ *testing.T, root string) { _ = os.Chmod(filepath.Join(root, "prv", "exit-home.der"), 0o644) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := newTestStore(t)
			if tc.setup != nil {
				tc.setup(t, store.root)
			}
			store.write(t, tc.file, tc.body)
			var err error
			if tc.file == "exit.json" {
				_, err = loadExitStore(store.root)
			} else {
				_, err = loadRelayStore(store.root)
			}
			if err == nil {
				t.Fatal("invalid store accepted")
			}
		})
	}
}

func TestStoreRequiresHelper(t *testing.T) {
	store := newTestStore(t)
	if _, err := loadRelayStore(store.root); err == nil {
		t.Fatal("missing relay.json accepted")
	}
}

// TestStagedExitRowsShareOnePolicy: two rows under one name are a key
// rotation, so they must agree on egress — admission trusts both certificates
// but a session runs under one table, and letting the rows differ would make
// row order decide policy. Different principals may differ freely.
func TestStagedExitRowsShareOnePolicy(t *testing.T) {
	two := func(first, second string) string {
		return fmt.Sprintf(`{"relays":[{"name":"relay_bazzite","public":"%s"%s},{"name":"relay_bazzite","public":"%s"%s}],"egress":{"ports":[443]}}`,
			testV5CertDERForTest(), first, testV5CertDERForTest(), second)
	}
	const (
		narrow    = `,"egress":{"ports":[443]}`
		none      = ""
		reordered = `,"egress":{"ports":[443],"additionalAllowedCidrs":["10.0.0.0/8"]}`
		withCIDR  = `,"egress":{"additionalAllowedCidrs":["10.0.0.0/8"],"ports":[443]}`
	)
	cases := []struct {
		name    string
		body    string
		wantErr bool
	}{
		{"both rows carry the same table", two(narrow, narrow), false},
		{"one row omits the table", two(narrow, none), true},
		{"the tables differ", two(narrow, `,"egress":{"ports":[80]}`), true},
		{"the same table spelled in another order", two(reordered, withCIDR), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := newTestStore(t)
			store.write(t, "exit.json", tc.body)
			_, err := loadExitStore(store.root)
			if tc.wantErr && err == nil {
				t.Fatal("staged rows with different egress were accepted")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("valid staged rows refused: %v", err)
			}
		})
	}
}

// testV5CertDERForTest is the suite certificate in the store's wire spelling.
func testV5CertDERForTest() string { return encodeCert(testV5CertDER) }
