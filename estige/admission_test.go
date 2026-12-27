package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"
)

// A captured proof must be rejected before its signature is verified; the
// cheap ring lookup cannot consume the nonce itself.
func TestNonceRingSeenNonceDoesNotConsume(t *testing.T) {
	r := newNonceRing(4)
	nonce := bytes.Repeat([]byte{0x42}, 16)
	if r.seenNonce(nonce) {
		t.Fatal("unused nonce reported as seen")
	}
	if !r.consume(nonce) {
		t.Fatal("first consume failed")
	}
	if !r.seenNonce(nonce) {
		t.Fatal("consumed nonce not reported as seen")
	}
	if r.consume(nonce) {
		t.Fatal("seenNonce consumed the nonce")
	}
}

func eAuthTestKey(t *testing.T) (ed25519.PrivateKey, ed25519.PublicKey) {
	t.Helper()
	priv := testHostKey(t)
	pub, ok := priv.Public().(ed25519.PublicKey)
	if !ok {
		t.Fatal("test key is not Ed25519")
	}
	return priv, pub
}

func TestEAuthRoundTrip(t *testing.T) {
	relayPriv, relayPub := eAuthTestKey(t)
	exitPriv, exitPub := eAuthTestKey(t)
	relayNonce := bytesOf(1)
	exitNonce := bytesOf(2)

	relayToken, err := mintRelayAuth(relayPriv, "relay_bazzite", "exit-home", relayNonce)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := verifyRelayAuth(relayToken, relayPub, "relay_bazzite", "exit-home"); err != nil || string(got) != string(relayNonce) {
		t.Fatalf("relay verify = %v, %v", got, err)
	}
	exitToken, err := mintExitAuth(exitPriv, "exit-home", "relay_bazzite", exitNonce, relayNonce)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := verifyExitAuth(exitToken, exitPub, "exit-home", "relay_bazzite", relayNonce); err != nil || string(got) != string(exitNonce) {
		t.Fatalf("exit verify = %v, %v", got, err)
	}
	if len(strings.Split(relayToken, ".")) != 5 {
		t.Fatalf("envelope is not five segments: %q", relayToken)
	}
}

// d284's v3 envelope: the token names the algorithm, so a proof and the pinned
// key must agree, and neither algorithm can stand in for the other.
func TestEAuthMLDSAProofs(t *testing.T) {
	relayPriv := testMLDSAKey(t)
	exitPriv := testMLDSAKey(t)
	relayNonce := bytesOf(5)
	exitNonce := bytesOf(6)

	relayToken, err := mintRelayAuth(relayPriv, "relay_bazzite", "exit-home", relayNonce)
	if err != nil {
		t.Fatal(err)
	}
	if token, _, _ := strings.Cut(relayToken, "."); token != authTokenMLDSA {
		t.Fatalf("relay token = %q, want %q", token, authTokenMLDSA)
	}
	if got, err := verifyRelayAuth(relayToken, relayPriv.Public(), "relay_bazzite", "exit-home"); err != nil || !bytes.Equal(got, relayNonce) {
		t.Fatalf("relay verify = %v, %v", got, err)
	}
	exitToken, err := mintExitAuth(exitPriv, "exit-home", "relay_bazzite", exitNonce, relayNonce)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := verifyExitAuth(exitToken, exitPriv.Public(), "exit-home", "relay_bazzite", relayNonce); err != nil || !bytes.Equal(got, exitNonce) {
		t.Fatalf("exit verify = %v, %v", got, err)
	}

	edPriv, edPub := eAuthTestKey(t)
	edToken, err := mintRelayAuth(edPriv, "relay_bazzite", "exit-home", relayNonce)
	if err != nil {
		t.Fatal(err)
	}
	// The refusal must be the token/key mismatch, not a signature that happens
	// to be the wrong size: the size rule alone would hide a deleted check.
	if _, err := verifyRelayAuth(edToken, relayPriv.Public(), "relay_bazzite", "exit-home"); err == nil || !strings.Contains(err.Error(), "token does not match the pinned key") {
		t.Fatalf("v2 proof under an ML-DSA key: %v", err)
	}
	if _, err := verifyRelayAuth(relayToken, edPub, "relay_bazzite", "exit-home"); err == nil || !strings.Contains(err.Error(), "token does not match the pinned key") {
		t.Fatalf("v3 proof under an Ed25519 key: %v", err)
	}
	// The exit direction carries the same binding; without these the check
	// could be deleted from verifyExitAuth and the suite would stay green.
	edExitToken, err := mintExitAuth(edPriv, "exit-home", "relay_bazzite", exitNonce, relayNonce)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifyExitAuth(edExitToken, exitPriv.Public(), "exit-home", "relay_bazzite", relayNonce); err == nil || !strings.Contains(err.Error(), "token does not match the pinned key") {
		t.Fatalf("v2 exit proof under an ML-DSA key: %v", err)
	}
	if _, err := verifyExitAuth(exitToken, edPub, "exit-home", "relay_bazzite", relayNonce); err == nil || !strings.Contains(err.Error(), "token does not match the pinned key") {
		t.Fatalf("v3 exit proof under an Ed25519 key: %v", err)
	}

	parts := strings.Split(relayToken, ".")
	sig, err := base64.RawURLEncoding.DecodeString(parts[4])
	if err != nil {
		t.Fatal(err)
	}
	sig[len(sig)/2] ^= 0x01
	parts[4] = base64.RawURLEncoding.EncodeToString(sig)
	if _, err := verifyRelayAuth(strings.Join(parts, "."), relayPriv.Public(), "relay_bazzite", "exit-home"); err == nil {
		t.Fatal("a tampered ML-DSA proof verified")
	}

	shortSig := authTokenMLDSA + ".relay_bazzite." +
		base64.RawURLEncoding.EncodeToString(relayNonce) + "." +
		parts[3] + "." +
		base64.RawURLEncoding.EncodeToString(make([]byte, ed25519.SignatureSize))
	if _, err := verifyRelayAuth(shortSig, relayPriv.Public(), "relay_bazzite", "exit-home"); err == nil {
		t.Fatal("a v3 token with an Ed25519-sized signature was accepted")
	}
}

func bytesOf(seed byte) []byte {
	out := make([]byte, 16)
	for i := range out {
		out[i] = seed + byte(i)
	}
	return out
}

func TestEAuthRejects(t *testing.T) {
	relayPriv, relayPub := eAuthTestKey(t)
	exitPriv, exitPub := eAuthTestKey(t)
	relayNonce := bytesOf(3)
	exitNonce := bytesOf(4)
	relayToken, err := mintRelayAuth(relayPriv, "relay_bazzite", "exit-home", relayNonce)
	if err != nil {
		t.Fatal(err)
	}
	exitToken, err := mintExitAuth(exitPriv, "exit-home", "relay_bazzite", exitNonce, relayNonce)
	if err != nil {
		t.Fatal(err)
	}

	parts := strings.Split(relayToken, ".")
	tamperedSig := append([]string(nil), parts...)
	tamperedSig[4] = strings.Repeat("A", len(tamperedSig[4]))
	extraSegment := relayToken + ".extra"
	wrongToken := append([]string(nil), parts...)
	wrongToken[0] = "v3"
	paddedNonce := append([]string(nil), parts...)
	paddedNonce[2] += "="
	paddedExpiry := append([]string(nil), parts...)
	paddedExpiry[3] += "="

	cases := []struct {
		name string
		run  func() error
	}{
		{"wrong direction", func() error {
			_, err := verifyExitAuth(relayToken, relayPub, "exit-home", "relay_bazzite", relayNonce)
			return err
		}},
		{"wrong sender name", func() error { _, err := verifyRelayAuth(relayToken, relayPub, "relay_laptop", "exit-home"); return err }},
		{"wrong peer name", func() error {
			_, err := verifyRelayAuth(relayToken, relayPub, "relay_bazzite", "exit-other")
			return err
		}},
		{"wrong bound nonce", func() error {
			_, err := verifyExitAuth(exitToken, exitPub, "exit-home", "relay_bazzite", bytesOf(9))
			return err
		}},
		{"tampered signature", func() error {
			_, err := verifyRelayAuth(strings.Join(tamperedSig, "."), relayPub, "relay_bazzite", "exit-home")
			return err
		}},
		{"extra segment", func() error {
			_, err := verifyRelayAuth(extraSegment, relayPub, "relay_bazzite", "exit-home")
			return err
		}},
		{"wrong token", func() error {
			_, err := verifyRelayAuth(strings.Join(wrongToken, "."), relayPub, "relay_bazzite", "exit-home")
			return err
		}},
		{"padded nonce", func() error {
			_, err := verifyRelayAuth(strings.Join(paddedNonce, "."), relayPub, "relay_bazzite", "exit-home")
			return err
		}},
		{"padded expiry", func() error {
			_, err := verifyRelayAuth(strings.Join(paddedExpiry, "."), relayPub, "relay_bazzite", "exit-home")
			return err
		}},
		{"two headers", func() error { _, err := parseEAuthHeader([]string{relayToken, relayToken}); return err }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.run(); err == nil {
				t.Fatal("invalid token accepted")
			}
		})
	}
	if _, err := parseEAuthHeader(nil); !errors.Is(err, errAuthCardinality) {
		t.Fatalf("missing header: %v", err)
	}
}

// A proof's signed expiry bounds its replay window: a captured proof cannot be
// reused after proofLifetime even when the nonce ring has evicted its nonce or
// the process restarted, and an extended expiry fails the signature.
func TestEAuthSignedExpiry(t *testing.T) {
	relayPriv, relayPub := eAuthTestKey(t)
	exitPriv, exitPub := eAuthTestKey(t)
	relayNonce := bytesOf(11)
	exitNonce := bytesOf(12)
	minted := time.Date(2026, time.November, 21, 12, 0, 0, 0, time.UTC)
	relayToken, err := mintRelayAuthAt(minted, relayPriv, "relay_bazzite", "exit-home", relayNonce)
	if err != nil {
		t.Fatal(err)
	}
	exitToken, err := mintExitAuthAt(minted, exitPriv, "exit-home", "relay_bazzite", exitNonce, relayNonce)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := verifyRelayAuthAt(minted.Add(proofLifetime-time.Millisecond), relayToken, relayPub, "relay_bazzite", "exit-home"); err != nil {
		t.Fatalf("proof at the last valid millisecond: %v", err)
	}
	if _, err := verifyRelayAuthAt(minted.Add(proofLifetime), relayToken, relayPub, "relay_bazzite", "exit-home"); err == nil {
		t.Fatal("an expired relay proof verified")
	}
	if _, err := verifyRelayAuthAt(minted.Add(-2*time.Second), relayToken, relayPub, "relay_bazzite", "exit-home"); err != nil {
		t.Fatalf("ordinary clock skew rejected a fresh proof: %v", err)
	}
	if _, err := verifyRelayAuthAt(minted.Add(-proofSkew-time.Second), relayToken, relayPub, "relay_bazzite", "exit-home"); err == nil {
		t.Fatal("a proof expiring beyond the skew bound verified")
	}
	if _, err := verifyExitAuthAt(minted.Add(proofLifetime), exitToken, exitPub, "exit-home", "relay_bazzite", relayNonce); err == nil {
		t.Fatal("an expired exit proof verified")
	}
	if _, err := verifyExitAuthAt(minted.Add(-proofSkew-time.Second), exitToken, exitPub, "exit-home", "relay_bazzite", relayNonce); err == nil {
		t.Fatal("an exit proof expiring beyond the skew bound verified")
	}

	// Editing the expiry segment without re-signing must fail the signature,
	// not just the freshness check: the expiry is inside the signed message.
	parts := strings.Split(relayToken, ".")
	future := encodeExpiryInt64(minted.Add(proofLifetime / 2).UnixMilli())
	parts[3] = base64.RawURLEncoding.EncodeToString(future)
	if _, err := verifyRelayAuthAt(minted, strings.Join(parts, "."), relayPub, "relay_bazzite", "exit-home"); err == nil {
		t.Fatal("a proof with an unsigned extended expiry verified")
	}
}

// Length-prefixing the signed fields means no two distinct tuples of name and
// peer can collide into the same signed bytes.
func TestAuthMessageDelimitsFields(t *testing.T) {
	if bytes.Equal(
		authMessage("label", []byte("ab"), []byte("c")),
		authMessage("label", []byte("a"), []byte("bc")),
	) {
		t.Fatal("distinct field tuples signed to identical bytes")
	}
}

// The single-use ring evicts by proofLifetime as well as by capacity, so an
// old nonce cannot push a live one out of a full ring.
func TestNonceRingTimeAware(t *testing.T) {
	now := time.Date(2026, time.November, 21, 12, 0, 0, 0, time.UTC)
	ring := newNonceRing(2)
	one, two, three := bytesOf(1), bytesOf(2), bytesOf(3)
	if !ring.consumeAt(one, now) || !ring.consumeAt(two, now.Add(time.Second)) {
		t.Fatal("fresh nonces were refused")
	}
	if ring.consumeAt(one, now.Add(time.Second)) {
		t.Fatal("a live nonce was accepted twice")
	}
	// one has aged past proofLifetime while two is still inside it. A fresh
	// nonce drops one by time, leaving the live nonce two in the ring.
	later := now.Add(proofLifetime + proofSkew + 500*time.Millisecond)
	if !ring.consumeAt(three, later) {
		t.Fatal("a fresh nonce was refused")
	}
	if ring.consumeAt(two, later) {
		t.Fatal("time-based eviction pushed a live nonce out of the ring")
	}
	if ring.consumeAt(three, later) {
		t.Fatal("a live nonce was accepted twice")
	}
	if !ring.consumeAt(one, later) {
		t.Fatal("an expired nonce was still considered used")
	}
}
