package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func admissionMaterial(t *testing.T, priv ed25519.PrivateKey) []byte {
	t.Helper()
	der, err := mintPrincipalCertificate(priv, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return der
}

func admissionPub(t *testing.T, priv ed25519.PrivateKey) ed25519.PublicKey {
	t.Helper()
	pub, ok := priv.Public().(ed25519.PublicKey)
	if !ok {
		t.Fatal("key is not Ed25519")
	}
	return pub
}

func TestValidateRelayAdmission(t *testing.T) {
	relayPriv := testHostKey(t)
	relayDER := admissionMaterial(t, relayPriv)
	exitPriv := testHostKey(t)
	exitDER := admissionMaterial(t, exitPriv)
	trust := admissionTrust{"relay_bazzite": {pinCert(relayCertFromDER(t, relayDER))}}

	headers, _, err := channelRequestHeaders(relayPriv, "relay_bazzite", "exit-home", relayDER)
	if err != nil {
		t.Fatal(err)
	}
	result, err := validateRelayAdmission(headers.Values(eKeyHeader), headers.Values(eRelayAuthHeader), trust, "exit-home", newNonceRing(4))
	if err != nil {
		t.Fatal(err)
	}
	if result.Name != "relay_bazzite" || len(result.Nonce) != 16 || !result.Cert.Equal(trust["relay_bazzite"][0].Cert) {
		t.Fatalf("result = %+v", result)
	}

	response, err := channelResponseHeaders(exitPriv, "exit-home", "relay_bazzite", result.Nonce, exitDER)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifyExitAuth(response.Get(eExitAuthHeader), admissionPub(t, exitPriv), "exit-home", "relay_bazzite", result.Nonce); err != nil {
		t.Fatalf("exit proof: %v", err)
	}
}

func relayCertFromDER(t *testing.T, der []byte) *x509.Certificate {
	t.Helper()
	cert, err := parsePrincipalCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return cert
}

func TestValidateRelayAdmissionFailures(t *testing.T) {
	relayPriv := testHostKey(t)
	relayDER := admissionMaterial(t, relayPriv)
	otherPriv := testHostKey(t)
	otherDER := admissionMaterial(t, otherPriv)

	headers, _, err := channelRequestHeaders(relayPriv, "relay_bazzite", "exit-home", relayDER)
	if err != nil {
		t.Fatal(err)
	}
	trust := admissionTrust{"relay_bazzite": {pinCert(relayCertFromDER(t, relayDER))}}

	wrongKey := make(http.Header)
	wrongKey.Set(eRelayAuthHeader, headers.Get(eRelayAuthHeader))
	wrongKey.Set(eKeyHeader, keyIDForCert(otherDER))
	_, err = validateRelayAdmission(wrongKey.Values(eKeyHeader), wrongKey.Values(eRelayAuthHeader), trust, "exit-home", newNonceRing(4))
	var untrusted *untrustedPeerError
	if !errors.As(err, &untrusted) || untrusted.Name != "relay_bazzite" {
		t.Fatalf("wrong key id: %v", err)
	}

	unknown, _, err := channelRequestHeaders(otherPriv, "relay_laptop", "exit-home", otherDER)
	if err != nil {
		t.Fatal(err)
	}
	_, err = validateRelayAdmission(unknown.Values(eKeyHeader), unknown.Values(eRelayAuthHeader), trust, "exit-home", newNonceRing(4))
	if !errors.As(err, &untrusted) || untrusted.Name != "relay_laptop" {
		t.Fatalf("unknown principal: %v", err)
	}

	tampered := strings.Replace(headers.Get(eRelayAuthHeader), "v2.", "v3.", 1)
	_, err = validateRelayAdmission(headers.Values(eKeyHeader), []string{tampered}, trust, "exit-home", newNonceRing(4))
	if err == nil || errors.As(err, &untrusted) {
		t.Fatalf("tampered token: %v", err)
	}

	// The name half of the key matters: a peer pinned as relay_alpha that
	// signs an envelope claiming relay_beta must not be admitted under
	// relay_beta's row, or it would run under that row's egress table. A
	// lookup that only matched the id would admit this.
	alphaPriv := testHostKey(t)
	alphaDER := admissionMaterial(t, alphaPriv)
	twoNames := admissionTrust{
		"relay_alpha": {pinCert(relayCertFromDER(t, alphaDER))},
		"relay_beta":  {pinCert(relayCertFromDER(t, admissionMaterial(t, testHostKey(t))))},
	}
	claimed, _, err := channelRequestHeaders(alphaPriv, "relay_beta", "exit-home", alphaDER)
	if err != nil {
		t.Fatal(err)
	}
	_, err = validateRelayAdmission(claimed.Values(eKeyHeader), claimed.Values(eRelayAuthHeader), twoNames, "exit-home", newNonceRing(4))
	var claimedErr *untrustedPeerError
	if !errors.As(err, &claimedErr) || claimedErr.Name != "relay_beta" {
		t.Fatalf("a peer pinned under another name was admitted: %v", err)
	}
}

func TestTrustMapFromTheExitStore(t *testing.T) {
	cert := relayCertFromDER(t, admissionMaterial(t, testHostKey(t)))
	var relayRow relayPeerEntry
	relayRow.Name = "relay_bazzite"
	relayRow.Cert = cert
	exit := &exitStore{Relays: []relayPeerEntry{relayRow}}
	// The row pins the certificate AND the key id its owner presents (d284),
	// so a lookup by the id the peer sends finds the certificate again.
	found := pinnedByKeyID(trustFromExitStore(exit), "relay_bazzite", keyIDForCert(cert.Raw))
	if found == nil || !found.Equal(cert) {
		t.Fatal("exit trust map lost its pinned certificate")
	}
}

func TestMutualAdmissionAndSingleUseProofs(t *testing.T) {
	relayPriv, exitPriv := testHostKey(t), testHostKey(t)
	relayDER, exitDER := admissionMaterial(t, relayPriv), admissionMaterial(t, exitPriv)
	exitTrust := admissionTrust{"relay": {pinCert(relayCertFromDER(t, relayDER))}}
	relayTrust := admissionTrust{"exit": {pinCert(relayCertFromDER(t, exitDER))}}
	exitRing, relayRing := newNonceRing(4), newNonceRing(4)

	headers, nonce, err := channelRequestHeaders(relayPriv, "relay", "exit", relayDER)
	if err != nil {
		t.Fatal(err)
	}
	result, err := validateRelayAdmission(headers.Values(eKeyHeader), headers.Values(eRelayAuthHeader), exitTrust, "exit", exitRing)
	if err != nil {
		t.Fatal(err)
	}
	response, err := admissionResponse(exitPriv, "exit", exitDER, &result)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateExitAdmission(response.Values(eKeyHeader), response.Values(eExitAuthHeader), relayTrust, "exit", "relay", nonce, relayRing); err != nil {
		t.Fatal(err)
	}

	// Both halves are single-use: the same bytes cannot answer a second
	// exchange, even though their signatures and pins are still valid.
	if _, err := validateRelayAdmission(headers.Values(eKeyHeader), headers.Values(eRelayAuthHeader), exitTrust, "exit", exitRing); err == nil {
		t.Fatal("replayed relay proof was accepted")
	}
	if err := validateExitAdmission(response.Values(eKeyHeader), response.Values(eExitAuthHeader), relayTrust, "exit", "relay", nonce, relayRing); err == nil {
		t.Fatal("replayed exit proof was accepted")
	}

	// A captured exit proof does not bind a later relay nonce.
	fresh, freshNonce, err := channelRequestHeaders(relayPriv, "relay", "exit", relayDER)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := validateRelayAdmission(fresh.Values(eKeyHeader), fresh.Values(eRelayAuthHeader), exitTrust, "exit", exitRing); err != nil {
		t.Fatal(err)
	}
	if err := validateExitAdmission(response.Values(eKeyHeader), response.Values(eExitAuthHeader), relayTrust, "exit", "relay", freshNonce, relayRing); err == nil {
		t.Fatal("exit proof from another exchange verified")
	}
}

func TestExitAdmissionRefusesWrongPin(t *testing.T) {
	exitPriv := testHostKey(t)
	exitDER := admissionMaterial(t, exitPriv)
	otherDER := admissionMaterial(t, testHostKey(t))
	relayPriv := testHostKey(t)
	relayDER := admissionMaterial(t, relayPriv)
	headers, nonce, err := channelRequestHeaders(relayPriv, "relay", "exit", relayDER)
	if err != nil {
		t.Fatal(err)
	}
	result, err := validateRelayAdmission(headers.Values(eKeyHeader), headers.Values(eRelayAuthHeader), admissionTrust{"relay": {pinCert(relayCertFromDER(t, relayDER))}}, "exit", newNonceRing(4))
	if err != nil {
		t.Fatal(err)
	}
	response, err := admissionResponse(exitPriv, "exit", exitDER, &result)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateExitAdmission(response.Values(eKeyHeader), response.Values(eExitAuthHeader), admissionTrust{"exit": {pinCert(relayCertFromDER(t, otherDER))}}, "exit", "relay", nonce, newNonceRing(4)); err == nil {
		t.Fatal("exit proof verified against the wrong pin")
	}
}

// d267: a store that admits nobody must refuse a well-formed peer exactly as
// it refuses an unpinned one — the empty set is a closed posture, not a bypass.
func TestEmptyAdmissionTrustRefusesEveryPeer(t *testing.T) {
	relayPriv := testHostKey(t)
	relayDER := admissionMaterial(t, relayPriv)
	headers, _, err := channelRequestHeaders(relayPriv, "relay", "exit", relayDER)
	if err != nil {
		t.Fatal(err)
	}
	_, err = validateRelayAdmission(headers.Values(eKeyHeader), headers.Values(eRelayAuthHeader), admissionTrust{}, "exit", newNonceRing(4))
	untrusted, ok := errors.AsType[*untrustedPeerError](err)
	if !ok {
		t.Fatalf("admission against an empty trust set = %v, want an untrusted peer", err)
	}
	if untrusted.Name != "relay" {
		t.Fatalf("untrusted peer = %+v", untrusted)
	}
}

func TestNonceRingEvictsAtCapacity(t *testing.T) {
	ring := newNonceRing(2)
	one, two, three := bytesOf(1), bytesOf(2), bytesOf(3)
	if !ring.consume(one) || !ring.consume(two) || ring.consume(one) {
		t.Fatal("ring did not track the first two nonces")
	}
	if !ring.consume(three) || ring.consume(two) {
		t.Fatal("ring did not evict the oldest nonce")
	}
}

// d131: a refused exit proof is a credential failure, not a carrier failure.
// The dial must stop at the first rung instead of demoting — otherwise an
// impostor that fails to answer with the pinned exit's proof simply gets the
// session handed to it on the next rung.
func TestWrongExitPinStopsTheLadder(t *testing.T) {
	s := newTunnelServer(t, true, egressConfig{AdditionalAllowedCidrs: []string{"127.0.0.0/8"}, Ports: []uint16{1}})
	exit := newHTTPSServer(t, s)
	exitAddr := exit.Listener.Addr().String()

	// The relay keeps the suite identity (so the exit admits it) but pins a
	// foreign certificate for the exit.
	foreignDER, err := mintPrincipalCertificate(testHostKey(t), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	relayFile := fmt.Sprintf(`{"exit":[{"endpoint":"wss://%s%s","name":%q,"public":%q}]}`,
		exitAddr, tunnelPath, testV5Principal, encodeCert(foreignDER))
	writeTestRoleFile(t, "relay.json", relayFile)
	logBuf := captureLog(t)
	// The hint's dedupe window is process-global, so a repeat run
	// (go test -count=2) must start it empty for this assertion to mean
	// anything.
	resetSeenHosts()
	httpAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(httpAddr, freeLoopbackAddr(t), "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	runCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runRelayNode(runCtx, cfg) }()
	waitForHealth(t, "http://"+httpAddr+healthPath)

	conn := rawDial(t, httpAddr)
	defer conn.Close()
	mustWrite(t, conn, "CONNECT "+testTargetAlias+":443 HTTP/1.1\r\nHost: "+testTargetAlias+"\r\n\r\n")
	status, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		t.Fatalf("CONNECT status: %v", err)
	}
	if strings.Contains(status, " 200 ") {
		t.Fatalf("the impostor exit served the session: %q", strings.TrimSpace(status))
	}
	// The refusal is terminal, and the relay still hands the operator the
	// hint the key id earned: one seen_hosts event, no next rung. The hint may
	// carry the name and id (d284) but never the pinned certificate or a proof.
	waitForLog(t, logBuf, `"msg":"seen_hosts"`)
	if dumped := logBuf.String(); strings.Contains(dumped, "trying h2-post-windowed") {
		t.Fatalf("a refused exit proof demoted the ladder:\n%s", dumped)
	}
	assertNoAdmissionMaterial(t, logBuf.String())
	req, err := http.NewRequestWithContext(runCtx, http.MethodGet, "http://"+httpAddr+healthPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	health, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer health.Body.Close()
	var body map[string]any
	if err := json.NewDecoder(health.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if last, _ := body["last_error"].(string); !strings.Contains(last, "channel admission failed") {
		t.Fatalf("last_error = %q, want the admission refusal", last)
	}
}

// An inner handshake failure must cost one warn line and one refused session
// (docs/d188) — never a process-killing panic on the nil stream innerChannel
// hands back. The fixture is an exit built from the production admission
// machinery that takes the websocket upgrade and then drops the stream: the
// relay's carrier opens, its admission answer verifies, and the inner TLS
// dies on EOF — the exact shape a wrong-pinned or expired exit certificate or
// a TLS-breaking middlebox produces on a live host.
func TestInnerHandshakeFailureRefusesAndSurvives(t *testing.T) {
	// A real server is booted only for its admission identity: the fake (srv)
	// handler below borrows the store's trust map, replay ring and signing
	// key, so the relay's carrier admission passes exactly as in production.
	srv := newTunnelServer(t, true, egressConfig{AdditionalAllowedCidrs: []string{"127.0.0.0/8"}, Ports: []uint16{1}})
	brokenExit := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		result, err := validateRelayAdmission(r.Header.Values(eKeyHeader), r.Header.Values(eRelayAuthHeader), srv.vpn.admission, srv.vpn.principal, srv.vpn.replay)
		if err != nil {
			writeFunnel404(w, r)
			return
		}
		if key := srv.vpn.keyByName(result.Name); key == nil {
			writeFunnel404(w, r)
			return
		}
		response, err := admissionResponse(srv.vpn.private, srv.vpn.principal, srv.vpn.selfDER, &result)
		if err != nil {
			http.Error(w, "admission-response-failed", http.StatusInternalServerError)
			return
		}
		conn, brw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			return
		}
		var hdr strings.Builder
		hdr.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n")
		hdr.WriteString("Sec-WebSocket-Accept: " + wsAcceptKey(r.Header.Get("Sec-WebSocket-Key")) + "\r\n")
		for name, values := range response {
			for _, v := range values {
				hdr.WriteString(name + ": " + v + "\r\n")
			}
		}
		hdr.WriteString("\r\n")
		if _, err := brw.WriteString(hdr.String()); err != nil {
			conn.Close()
			return
		}
		if err := brw.Flush(); err != nil {
			conn.Close()
			return
		}
		// The break: admission answered, the carrier is open, and the inner
		// TLS now reads EOF instead of a ServerHello.
		conn.Close()
	})
	// wss at the edge (a cleartext ws:// endpoint needs -insecure-exit, d171);
	// ALPN http/1.1, so the ladder settles on the websocket carrier.
	front := newTLSFront(t, newHTTPServer(t, brokenExit), false)
	writeTestRelayJSON(t, front.URL+tunnelPath)
	logBuf := captureLog(t)
	resetSeenHosts()
	t.Setenv(envClientLabel, "inner-handshake-refusal")
	httpAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(httpAddr, freeLoopbackAddr(t), "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	runCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runRelayNode(runCtx, cfg) }()
	waitForHealth(t, "http://"+httpAddr+healthPath)

	connect := func() string {
		conn := rawDial(t, httpAddr)
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
		mustWrite(t, conn, "CONNECT "+testTargetAlias+":443 HTTP/1.1\r\nHost: "+testTargetAlias+"\r\n\r\n")
		status, err := bufio.NewReader(conn).ReadString('\n')
		if err != nil {
			t.Fatalf("CONNECT was never answered — the relay died on the failed handshake: %v", err)
		}
		return status
	}

	if status := connect(); strings.Contains(status, " 200 ") {
		t.Fatalf("a failed inner handshake served the session: %q", strings.TrimSpace(status))
	}
	waitForLog(t, logBuf, "inner handshake failed on websocket")
	// The process-fatal shape was a second panic inside the deferred close:
	// the relay must still serve a second session and its health endpoint.
	if status := connect(); strings.Contains(status, " 200 ") {
		t.Fatalf("the second CONNECT was served after a failed handshake: %q", strings.TrimSpace(status))
	}
	waitForHealth(t, "http://"+httpAddr+healthPath)
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("runRelayNode: %v", err)
	}
}

// d133's staged rotation: one exit name carrying two certificates. Admission
// trusts either row and the inner channel must pin the same set — a relay
// that pinned only row 0 would clear the proof and then die in the handshake
// until the operator reordered the rows.
func TestStagedExitRotationPinsEveryRow(t *testing.T) {
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "rotation-ok")
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())
	s := newTunnelServer(t, true, egressConfig{AdditionalAllowedCidrs: []string{"127.0.0.0/8"}, Ports: []uint16{upPort}})
	exit := newHTTPSServer(t, s)
	exitAddr := exit.Listener.Addr().String()

	// A foreign certificate first, the live one second: row order must not
	// decide whether the session works.
	foreignDER, err := mintPrincipalCertificate(testHostKey(t), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	relayFile := fmt.Sprintf(`{"exit":[{"endpoint":"wss://%s%s","name":%q,"public":%q},{"endpoint":"wss://%s%s","name":%q,"public":%q}]}`,
		exitAddr, tunnelPath, testV5Principal, encodeCert(foreignDER),
		exitAddr, tunnelPath, testV5Principal, encodeCert(testV5CertDER))
	writeTestRoleFile(t, "relay.json", relayFile)
	httpAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(httpAddr, freeLoopbackAddr(t), "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.peerCerts) != 2 {
		t.Fatalf("pinned %d certificates for a two-row exit, want both", len(cfg.peerCerts))
	}
	rctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runRelayNode(rctx, cfg) }()
	waitForHealth(t, "http://"+httpAddr+healthPath)

	conn := rawDial(t, httpAddr)
	defer conn.Close()
	mustWrite(t, conn, fmt.Sprintf("CONNECT %s:%d HTTP/1.1\r\nHost: %s\r\n\r\nGET /rot HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n",
		testTargetAlias, upPort, testTargetAlias))
	br := bufio.NewReader(conn)
	status, err := br.ReadString('\n')
	if err != nil || !strings.Contains(status, " 200 ") {
		t.Fatalf("CONNECT: %q err=%v", status, err)
	}
	resp := readHTTPResponse(t, br)
	defer resp.Body.Close()
	if body, _ := io.ReadAll(resp.Body); string(body) != "rotation-ok" {
		t.Fatalf("body=%q, want the tunnel to survive a staged exit rotation", body)
	}
}

// argv may name the peer (exit row / security principal), and each row carries
// the endpoint it answers at; the store's first row is only the implicit
// default (d236/d268).
func TestRelaySelectionNamesTheExit(t *testing.T) {
	store, err := loadRelayStore(mustStoreRoot(t))
	if err != nil {
		t.Fatal(err)
	}
	if name, certs, endpoint, err := store.selectExit(""); err != nil || len(certs) == 0 || name != testV5Principal || endpoint == "" {
		t.Fatalf("default selection: name=%q certs=%d endpoint=%q err=%v", name, len(certs), endpoint, err)
	}
	if _, _, _, err := store.selectExit("no-such-exit"); err == nil {
		t.Fatal("an exit name the store does not pin was accepted")
	}

	// Two peers at two endpoints: the dial follows the selected row, and the
	// other row is never a fallback (d268).
	writeTestRelayJSONRows(t, []testRelayRow{
		{endpoint: "https://exit-a.example:8443/vpn", name: testV5Principal, public: encodeCert(testV5CertDER)},
		{endpoint: "wss://exit-b.example/vpn", name: "exit-far", public: encodeCert(testV5CertDER)},
	})
	t.Setenv(envClientLabel, "selection")
	cfg, err := relayConfigFromEnv(freeLoopbackAddr(t), freeLoopbackAddr(t), "", false, true)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.peerName != testV5Principal || cfg.tunnelURL.Host != "exit-a.example:8443" {
		t.Fatalf("default row = %q at %s", cfg.peerName, cfg.tunnelURL)
	}
	far, err := relayConfigFromEnv(freeLoopbackAddr(t), freeLoopbackAddr(t), "exit-far", false, true)
	if err != nil {
		t.Fatal(err)
	}
	if far.peerName != "exit-far" || far.tunnelURL.Host != "exit-b.example" || far.tunnelURL.Scheme != schemeWSS {
		t.Fatalf("named row = %q at %s", far.peerName, far.tunnelURL)
	}
	if len(far.admission) != 1 || len(far.admission["exit-far"]) == 0 {
		t.Fatalf("admission = %+v", far.admission)
	}

	// The degraded switch reads the row being dialed, not the rows left alone.
	writeTestRelayJSONRows(t, []testRelayRow{
		{endpoint: "wss://exit-a.example/vpn", name: testV5Principal, public: encodeCert(testV5CertDER)},
		{endpoint: "ws://exit-b.example/vpn", name: "exit-far", public: encodeCert(testV5CertDER)},
	})
	if _, err := relayConfigFromEnv(freeLoopbackAddr(t), freeLoopbackAddr(t), "exit-far", false, false); err == nil {
		t.Fatal("a cleartext row reached the dial without -insecure-exit")
	}
	if _, err := relayConfigFromEnv(freeLoopbackAddr(t), freeLoopbackAddr(t), "", false, false); err != nil {
		t.Fatalf("an unselected cleartext row refused the dial: %v", err)
	}
}

// d284's phase B wire: the exchange names the pinned certificate and never
// carries it, so the retired e-pub spelling must not reappear.
func TestWireCarriesTheKeyIDNotTheCertificate(t *testing.T) {
	priv := testHostKey(t)
	der := admissionMaterial(t, priv)
	hdr, _, err := channelRequestHeaders(priv, "relay_bazzite", "exit-home", der)
	if err != nil {
		t.Fatal(err)
	}
	if got := hdr.Get(eKeyHeader); got != keyIDForCert(der) {
		t.Fatalf("key id = %q, want %q", got, keyIDForCert(der))
	}
	if values := hdr.Values(eKeyHeader); len(values) != 1 {
		t.Fatalf("key id cardinality = %d", len(values))
	}
	if got := hdr.Get("E-Pub"); got != "" {
		t.Fatalf("the retired e-pub header reappeared: %q", got)
	}
	certWire := encodeCert(der)
	for name, values := range hdr {
		for _, value := range values {
			if strings.Contains(value, certWire) {
				t.Fatalf("header %s carried the certificate", name)
			}
		}
	}
	response, err := channelResponseHeaders(priv, "exit-home", "relay_bazzite", bytesOf(7), der)
	if err != nil {
		t.Fatal(err)
	}
	if got := response.Get(eKeyHeader); got != keyIDForCert(der) {
		t.Fatalf("response key id = %q", got)
	}
	if got := response.Get("E-Pub"); got != "" {
		t.Fatalf("the retired e-pub header reappeared on a response: %q", got)
	}
}

// A staged rotation pins two certificates under one name (d133); each row's
// key id admits, and a third identity claiming the same name does not.
func TestStagedRotationAdmitsEitherKeyID(t *testing.T) {
	privA, privB, privC := testHostKey(t), testHostKey(t), testHostKey(t)
	derA, derB, derC := admissionMaterial(t, privA), admissionMaterial(t, privB), admissionMaterial(t, privC)
	trust := admissionTrust{"relay_bazzite": {
		pinCert(relayCertFromDER(t, derA)),
		pinCert(relayCertFromDER(t, derB)),
	}}
	for name, row := range map[string]struct {
		priv ed25519.PrivateKey
		der  []byte
	}{"first row": {privA, derA}, "second row": {privB, derB}} {
		t.Run(name, func(t *testing.T) {
			hdr, _, err := channelRequestHeaders(row.priv, "relay_bazzite", "exit-home", row.der)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := validateRelayAdmission(hdr.Values(eKeyHeader), hdr.Values(eRelayAuthHeader), trust, "exit-home", newNonceRing(4)); err != nil {
				t.Fatalf("pinned row refused: %v", err)
			}
		})
	}
	hdr, _, err := channelRequestHeaders(privC, "relay_bazzite", "exit-home", derC)
	if err != nil {
		t.Fatal(err)
	}
	_, err = validateRelayAdmission(hdr.Values(eKeyHeader), hdr.Values(eRelayAuthHeader), trust, "exit-home", newNonceRing(4))
	var untrusted *untrustedPeerError
	if !errors.As(err, &untrusted) || untrusted.Key != keyIDForCert(derC) {
		t.Fatalf("unpinned third identity: %v", err)
	}
}
