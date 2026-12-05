package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
)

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
	if len(strings.Split(relayToken, ".")) != 4 {
		t.Fatalf("envelope is not four segments: %q", relayToken)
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
	sig, err := base64.RawURLEncoding.DecodeString(parts[3])
	if err != nil {
		t.Fatal(err)
	}
	sig[len(sig)/2] ^= 0x01
	parts[3] = base64.RawURLEncoding.EncodeToString(sig)
	if _, err := verifyRelayAuth(strings.Join(parts, "."), relayPriv.Public(), "relay_bazzite", "exit-home"); err == nil {
		t.Fatal("a tampered ML-DSA proof verified")
	}

	shortSig := authTokenMLDSA + ".relay_bazzite." +
		base64.RawURLEncoding.EncodeToString(relayNonce) + "." +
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
	tamperedSig[3] = strings.Repeat("A", len(tamperedSig[3]))
	extraSegment := relayToken + ".extra"
	wrongToken := append([]string(nil), parts...)
	wrongToken[0] = "v3"
	paddedNonce := append([]string(nil), parts...)
	paddedNonce[2] += "="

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
