// admission.go — the blind proof pair and the untrusted-peer hint (d236/d131).
//
// WHY each direction has its own header: a single `E-Auth` made the reader
// decode a direction from the payload, and an auditor could not tell which
// half an exchange carried from the header set alone. `e-relay-auth` rides a
// request, `e-exit-auth` a response, and the signed label still binds the
// direction, so a proof cannot be reflected.
//
// WHY the envelope keeps four segments: d131 pinned the grammar and the signed
// bytes; only the header names changed.
package main

import (
	"crypto"
	"crypto/ed25519"
	"crypto/mldsa"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"
)

const (
	// eRelayAuthHeader rides the relay's request, eExitAuthHeader the exit's
	// response, and eKeyHeader names the sender's pinned certificate by key id
	// (d284). The values are canonical MIME case because Go's http.Header
	// stores that form; the wire spelling is case-insensitive (HTTP/2
	// lowercases it), and prose names them e-relay-auth / e-exit-auth / e-key.
	eRelayAuthHeader = "E-Relay-Auth"
	eExitAuthHeader  = "E-Exit-Auth"
	// The token versions the signature grammar, and each one is bound to one
	// algorithm: v2 filled 64 bytes of Ed25519 (d131), v3 fills ML-DSA-65's
	// 3309 (d284). A node refuses a token it cannot size before computing
	// anything, which is what keeps a re-versioned envelope from being
	// half-understood.
	authTokenEd25519 = "v2"
	authTokenMLDSA   = "v3"
	// replayRingSize is d131's 64 Ki-entry single-use ring. It is consumed
	// only by proofs that already verified, so only a peer holding a
	// principal key can fill it; eviction after 64 Ki genuine exchanges is
	// an accounting bound, not a clock (d104's no-clock auth law).
	replayRingSize = 64 << 10
)

const (
	dirRelayToExit = "relay-to-exit"
	dirExitToRelay = "exit-to-relay"
)

// proofLabel binds one direction to one envelope token. The token and the
// signed prefix move together (d131), so a v2 signature can never be replayed
// as a v3 one or the reverse, whatever the key type.
func proofLabel(token, direction string) string {
	return "estige/" + token + "/" + direction
}

// proofToken names the envelope grammar a public key's signature fills. An
// unaccepted key type answers the empty token, which no parsed envelope can
// carry.
func proofToken(pub crypto.PublicKey) string {
	switch key := pub.(type) {
	case ed25519.PublicKey:
		if len(key) == ed25519.PublicKeySize {
			return authTokenEd25519
		}
	case *mldsa.PublicKey:
		if key.Parameters() == mldsa.MLDSA65() {
			return authTokenMLDSA
		}
	}
	return ""
}

// proofSignatureSize is the one length rule per token: a proof whose signature
// cannot be the size its token promises is malformed, not merely unverified.
func proofSignatureSize(token string) (int, bool) {
	switch token {
	case authTokenEd25519:
		return ed25519.SignatureSize, true
	case authTokenMLDSA:
		return mldsa.MLDSA65().SignatureSize(), true
	}
	return 0, false
}

// verifyProof runs the algorithm the pinned key names.
func verifyProof(pub crypto.PublicKey, msg, sig []byte) bool {
	switch key := pub.(type) {
	case ed25519.PublicKey:
		return ed25519.Verify(key, msg, sig)
	case *mldsa.PublicKey:
		return mldsa.Verify(key, msg, sig, nil) == nil
	}
	return false
}

var errAuthCardinality = errors.New("the auth header must appear exactly once")

type authEnvelope struct {
	Token string
	Name  string
	Nonce []byte
	Sig   []byte
}

func parseEAuthHeader(values []string) (authEnvelope, error) {
	if len(values) != 1 {
		return authEnvelope{}, fmt.Errorf("%w: got %d", errAuthCardinality, len(values))
	}
	parts := strings.Split(values[0], ".")
	if len(parts) != 4 {
		return authEnvelope{}, errors.New("malformed auth envelope")
	}
	sigSize, known := proofSignatureSize(parts[0])
	if !known {
		return authEnvelope{}, errors.New("malformed auth envelope")
	}
	if err := validPrincipal(parts[1]); err != nil {
		return authEnvelope{}, fmt.Errorf("auth envelope name: %w", err)
	}
	nonce, err := decodeAuthField(parts[2], 16, "nonce")
	if err != nil {
		return authEnvelope{}, err
	}
	sig, err := decodeAuthField(parts[3], sigSize, "signature")
	if err != nil {
		return authEnvelope{}, err
	}
	return authEnvelope{Token: parts[0], Name: parts[1], Nonce: nonce, Sig: sig}, nil
}

func decodeAuthField(value string, want int, what string) ([]byte, error) {
	if len(value) != base64.RawURLEncoding.EncodedLen(want) {
		return nil, fmt.Errorf("auth %s has the wrong length", what)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return nil, fmt.Errorf("decode auth %s: %w", what, err)
	}
	if len(decoded) != want {
		return nil, fmt.Errorf("auth %s has the wrong byte count", what)
	}
	if got := base64.RawURLEncoding.EncodeToString(decoded); got != value {
		return nil, fmt.Errorf("auth %s is not canonical base64url", what)
	}
	return decoded, nil
}

func encodeEAuth(token, name string, nonce, sig []byte) string {
	return strings.Join([]string{
		token,
		name,
		base64.RawURLEncoding.EncodeToString(nonce),
		base64.RawURLEncoding.EncodeToString(sig),
	}, ".")
}

func authMessage(label string, fields ...[]byte) []byte {
	msg := make([]byte, 0, len(label)+64)
	msg = append(msg, label...)
	for _, field := range fields {
		msg = append(msg, field...)
	}
	return msg
}

func mintRelayAuth(priv crypto.Signer, relayName, exitName string, nonce []byte) (string, error) {
	if len(nonce) != 16 {
		return "", errors.New("relay nonce must be 16 bytes")
	}
	token := proofToken(priv.Public())
	if token == "" {
		return "", errors.New("relay key is not an accepted identity algorithm")
	}
	msg := authMessage(proofLabel(token, dirRelayToExit), nonce, []byte(relayName), []byte(exitName))
	sig, err := priv.Sign(rand.Reader, msg, crypto.Hash(0))
	if err != nil {
		return "", fmt.Errorf("sign relay proof: %w", err)
	}
	return encodeEAuth(token, relayName, nonce, sig), nil
}

func verifyRelayAuth(value string, pub crypto.PublicKey, relayName, exitName string) ([]byte, error) {
	env, err := parseEAuthHeader([]string{value})
	if err != nil {
		return nil, err
	}
	if env.Name != relayName {
		return nil, errors.New("relay proof names another principal")
	}
	if env.Token != proofToken(pub) {
		return nil, errors.New("relay proof token does not match the pinned key")
	}
	msg := authMessage(proofLabel(env.Token, dirRelayToExit), env.Nonce, []byte(relayName), []byte(exitName))
	if !verifyProof(pub, msg, env.Sig) {
		return nil, errors.New("relay proof signature failed")
	}
	return env.Nonce, nil
}

func mintExitAuth(priv crypto.Signer, exitName, relayName string, nonce, relayNonce []byte) (string, error) {
	if len(nonce) != 16 || len(relayNonce) != 16 {
		return "", errors.New("exit and relay nonces must be 16 bytes")
	}
	token := proofToken(priv.Public())
	if token == "" {
		return "", errors.New("exit key is not an accepted identity algorithm")
	}
	msg := authMessage(proofLabel(token, dirExitToRelay), nonce, relayNonce, []byte(exitName), []byte(relayName))
	sig, err := priv.Sign(rand.Reader, msg, crypto.Hash(0))
	if err != nil {
		return "", fmt.Errorf("sign exit proof: %w", err)
	}
	return encodeEAuth(token, exitName, nonce, sig), nil
}

func verifyExitAuth(value string, pub crypto.PublicKey, exitName, relayName string, relayNonce []byte) ([]byte, error) {
	if len(relayNonce) != 16 {
		return nil, errors.New("relay nonce must be 16 bytes")
	}
	env, err := parseEAuthHeader([]string{value})
	if err != nil {
		return nil, err
	}
	if env.Name != exitName {
		return nil, errors.New("exit proof names another principal")
	}
	if env.Token != proofToken(pub) {
		return nil, errors.New("exit proof token does not match the pinned key")
	}
	msg := authMessage(proofLabel(env.Token, dirExitToRelay), env.Nonce, relayNonce, []byte(exitName), []byte(relayName))
	if !verifyProof(pub, msg, env.Sig) {
		return nil, errors.New("exit proof signature failed")
	}
	return env.Nonce, nil
}

// nonceRing is one end's single-use proof cache. A nonce enters it only
// after its signature verifies, so a forged proof cannot grow the ring.
type nonceRing struct {
	mu    sync.Mutex
	seen  map[string]struct{}
	order []string
	head  int
}

func newNonceRing(size int) *nonceRing {
	if size < 1 {
		// A zero-capacity ring would panic on its first eviction; the only
		// honest reading of "no horizon" is one entry, never none.
		size = 1
	}
	return &nonceRing{seen: make(map[string]struct{}, size), order: make([]string, 0, size)}
}

// consume reports whether nonce is unused and marks it consumed. The ring
// evicts the oldest entry at capacity; no wall clock takes part.
func (r *nonceRing) consume(nonce []byte) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	key := string(nonce)
	if _, ok := r.seen[key]; ok {
		return false
	}
	if len(r.order) == cap(r.order) {
		delete(r.seen, r.order[r.head])
		r.order[r.head] = key
		r.head = (r.head + 1) % cap(r.order)
	} else {
		r.order = append(r.order, key)
	}
	r.seen[key] = struct{}{}
	return true
}
