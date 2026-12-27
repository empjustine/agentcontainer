// admission.go — the blind proof pair and the untrusted-peer hint (d236/d131).
//
// WHY each direction has its own header: a single `E-Auth` made the reader
// decode a direction from the payload, and an auditor could not tell which
// half an exchange carried from the header set alone. `e-relay-auth` rides a
// request, `e-exit-auth` a response, and the signed label still binds the
// direction, so a proof cannot be reflected.
//
// WHY the envelope carries an expiry: a captured proof was once replayable
// forever once the nonce ring evicted it or a node restarted. The signed expiry
// bounds a proof's life to proofLifetime, and the ring evicts by the same clock,
// so a proof outside its own window can neither verify nor occupy a slot.
//
// WHY the signed fields are length-prefixed: concatenation made ("ab","c") and
// ("a","bc") sign identical bytes, so the encoding itself must separate them.
// Only the header names changed from d131's original four-segment grammar.
package main

import (
	"crypto"
	"crypto/ed25519"
	"crypto/mldsa"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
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
	// replayRingSize is d131's 64 Ki-entry single-use ring, now also bounded by
	// time. It is consumed only by proofs that already verified, so only a peer
	// holding a principal key can fill it.
	replayRingSize = 64 << 10
	// proofLifetime is the signed lifetime of a proof.
	proofLifetime = 5 * time.Minute
	// proofSkew is the clock skew a verifier tolerates when judging an expiry
	// that lies ahead of its own clock, so NTP drift cannot reject fresh proofs.
	proofSkew = 30 * time.Second
	// proofExpirySize is the signed expiry's wire width: int64 Unix milliseconds.
	proofExpirySize = 8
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
	Token  string
	Name   string
	Nonce  []byte
	Expiry int64 // Unix milliseconds, signed by the proof
	Sig    []byte
}

func parseEAuthHeader(values []string) (authEnvelope, error) {
	return parseEAuthHeaderAt(time.Now(), values)
}

func parseEAuthHeaderAt(now time.Time, values []string) (authEnvelope, error) {
	if len(values) != 1 {
		return authEnvelope{}, fmt.Errorf("%w: got %d", errAuthCardinality, len(values))
	}
	parts := strings.Split(values[0], ".")
	if len(parts) != 5 {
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
	expiryBytes, err := decodeAuthField(parts[3], proofExpirySize, "expiry")
	if err != nil {
		return authEnvelope{}, err
	}
	expiry := int64(binary.BigEndian.Uint64(expiryBytes))
	maxExpiry := now.Add(proofLifetime + proofSkew).UnixMilli()
	if expiry <= now.UnixMilli() || expiry > maxExpiry {
		return authEnvelope{}, errors.New("auth proof expired or expiry out of range")
	}
	sig, err := decodeAuthField(parts[4], sigSize, "signature")
	if err != nil {
		return authEnvelope{}, err
	}
	return authEnvelope{Token: parts[0], Name: parts[1], Nonce: nonce, Expiry: expiry, Sig: sig}, nil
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

func encodeEAuth(token, name string, nonce []byte, expiry int64, sig []byte) string {
	return strings.Join([]string{
		token,
		name,
		base64.RawURLEncoding.EncodeToString(nonce),
		base64.RawURLEncoding.EncodeToString(encodeExpiryInt64(expiry)),
		base64.RawURLEncoding.EncodeToString(sig),
	}, ".")
}

// authMessage length-prefixes every field so no two distinct field tuples can
// produce the same signed bytes. The expiry rides inside the signature so an
// observer cannot extend a captured proof by editing the envelope.
func authMessage(label string, fields ...[]byte) []byte {
	msg := make([]byte, 0, len(label)+64)
	msg = appendAuthField(msg, []byte(label))
	for _, field := range fields {
		msg = appendAuthField(msg, field)
	}
	return msg
}

func appendAuthField(msg, field []byte) []byte {
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(len(field)))
	msg = append(msg, n[:]...)
	return append(msg, field...)
}

func mintRelayAuth(priv crypto.Signer, relayName, exitName string, nonce []byte) (string, error) {
	return mintRelayAuthAt(time.Now(), priv, relayName, exitName, nonce)
}

func mintRelayAuthAt(now time.Time, priv crypto.Signer, relayName, exitName string, nonce []byte) (string, error) {
	if len(nonce) != 16 {
		return "", errors.New("relay nonce must be 16 bytes")
	}
	token := proofToken(priv.Public())
	if token == "" {
		return "", errors.New("relay key is not an accepted identity algorithm")
	}
	expiry := now.Add(proofLifetime).UnixMilli()
	msg := authMessage(proofLabel(token, dirRelayToExit), nonce, encodeExpiryInt64(expiry), []byte(relayName), []byte(exitName))
	sig, err := priv.Sign(rand.Reader, msg, crypto.Hash(0))
	if err != nil {
		return "", fmt.Errorf("sign relay proof: %w", err)
	}
	return encodeEAuth(token, relayName, nonce, expiry, sig), nil
}

func verifyRelayAuth(value string, pub crypto.PublicKey, relayName, exitName string) ([]byte, error) {
	return verifyRelayAuthAt(time.Now(), value, pub, relayName, exitName)
}

func verifyRelayAuthAt(now time.Time, value string, pub crypto.PublicKey, relayName, exitName string) ([]byte, error) {
	env, err := parseEAuthHeaderAt(now, []string{value})
	if err != nil {
		return nil, err
	}
	if env.Name != relayName {
		return nil, errors.New("relay proof names another principal")
	}
	if env.Token != proofToken(pub) {
		return nil, errors.New("relay proof token does not match the pinned key")
	}
	msg := authMessage(proofLabel(env.Token, dirRelayToExit), env.Nonce, encodeExpiryInt64(env.Expiry), []byte(relayName), []byte(exitName))
	if !verifyProof(pub, msg, env.Sig) {
		return nil, errors.New("relay proof signature failed")
	}
	return env.Nonce, nil
}

func mintExitAuth(priv crypto.Signer, exitName, relayName string, nonce, relayNonce []byte) (string, error) {
	return mintExitAuthAt(time.Now(), priv, exitName, relayName, nonce, relayNonce)
}

func mintExitAuthAt(now time.Time, priv crypto.Signer, exitName, relayName string, nonce, relayNonce []byte) (string, error) {
	if len(nonce) != 16 || len(relayNonce) != 16 {
		return "", errors.New("exit and relay nonces must be 16 bytes")
	}
	token := proofToken(priv.Public())
	if token == "" {
		return "", errors.New("exit key is not an accepted identity algorithm")
	}
	expiry := now.Add(proofLifetime).UnixMilli()
	msg := authMessage(proofLabel(token, dirExitToRelay), nonce, relayNonce, encodeExpiryInt64(expiry), []byte(exitName), []byte(relayName))
	sig, err := priv.Sign(rand.Reader, msg, crypto.Hash(0))
	if err != nil {
		return "", fmt.Errorf("sign exit proof: %w", err)
	}
	return encodeEAuth(token, exitName, nonce, expiry, sig), nil
}

func verifyExitAuth(value string, pub crypto.PublicKey, exitName, relayName string, relayNonce []byte) ([]byte, error) {
	return verifyExitAuthAt(time.Now(), value, pub, exitName, relayName, relayNonce)
}

func verifyExitAuthAt(now time.Time, value string, pub crypto.PublicKey, exitName, relayName string, relayNonce []byte) ([]byte, error) {
	if len(relayNonce) != 16 {
		return nil, errors.New("relay nonce must be 16 bytes")
	}
	env, err := parseEAuthHeaderAt(now, []string{value})
	if err != nil {
		return nil, err
	}
	if env.Name != exitName {
		return nil, errors.New("exit proof names another principal")
	}
	if env.Token != proofToken(pub) {
		return nil, errors.New("exit proof token does not match the pinned key")
	}
	msg := authMessage(proofLabel(env.Token, dirExitToRelay), env.Nonce, relayNonce, encodeExpiryInt64(env.Expiry), []byte(exitName), []byte(relayName))
	if !verifyProof(pub, msg, env.Sig) {
		return nil, errors.New("exit proof signature failed")
	}
	return env.Nonce, nil
}

func encodeExpiryInt64(expiry int64) []byte {
	var b [proofExpirySize]byte
	binary.BigEndian.PutUint64(b[:], uint64(expiry))
	return b[:]
}

// nonceRing is one end's single-use proof cache. A nonce enters it only
// after its signature verifies, so a forged proof cannot grow the ring.
// Entries leave on either of two clocks: proofLifetime+proofSkew or capacity.
type nonceEntry struct {
	key string
	at  time.Time
}

type nonceRing struct {
	mu    sync.Mutex
	seen  map[string]struct{}
	order []nonceEntry // circular; entries are chronological from head
	head  int
	count int
}

func newNonceRing(size int) *nonceRing {
	if size < 1 {
		// A zero-capacity ring would panic on its first eviction; the only
		// honest reading of "no horizon" is one entry, never none.
		size = 1
	}
	return &nonceRing{seen: make(map[string]struct{}, size), order: make([]nonceEntry, size)}
}

// seenNonce reports whether nonce is in the ring without consuming it. It
// lets a verifier reject a replay before paying for a public-key verification;
// consume remains the authoritative single-use gate.
func (r *nonceRing) seenNonce(nonce []byte) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ok := r.seen[string(nonce)]
	return ok
}

// consume reports whether nonce is unused and marks it consumed. Entries older
// than proofLifetime+proofSkew are dropped first: an expired proof can never
// verify, so keeping its nonce would only evict a live one at capacity.
func (r *nonceRing) consume(nonce []byte) bool {
	return r.consumeAt(nonce, time.Now())
}

func (r *nonceRing) consumeAt(nonce []byte, now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := len(r.order)
	// head is the next free slot, so the oldest live entry sits count behind it.
	oldest := (r.head - r.count + n) % n
	for r.count > 0 && now.Sub(r.order[oldest].at) >= proofLifetime+proofSkew {
		delete(r.seen, r.order[oldest].key)
		r.order[oldest] = nonceEntry{}
		r.count--
		oldest = (oldest + 1) % n
	}
	key := string(nonce)
	if _, ok := r.seen[key]; ok {
		return false
	}
	if r.count == n {
		delete(r.seen, r.order[oldest].key)
		r.order[oldest] = nonceEntry{}
		r.count--
	}
	r.order[r.head] = nonceEntry{key: key, at: now}
	r.head = (r.head + 1) % n
	r.count++
	r.seen[key] = struct{}{}
	return true
}
