// v5admission.go — the admission pair: blind proofs and a pinned certificate set
// (d236); since d284 the wire names the pin by key id instead of carrying it.
//
// WHY the untrusted case carries its own error type: the handler writes one
// camouflage 404 either way, but only a well-formed key id that names no pinned
// row earns a seen_hosts line. Folding both cases into one error would either
// pollute the log or lose the operator's hint.
package main

import (
	"crypto"
	"crypto/rand"
	"crypto/x509"
	"errors"
	"fmt"
	"net/http"
)

// pinnedPeer is one row of a principal's pinned set: the certificate and the
// key id its owner presents (d284).
type pinnedPeer struct {
	Cert  *x509.Certificate
	KeyID string
}

// admissionTrust is a principal's pinned certificates. It is a set, not one
// cert: a staged rotation overlaps two entries under one name (d133) and
// either may be presented until the old one is removed.
type admissionTrust map[string][]pinnedPeer

// pinCert is the only way a certificate enters the trust set, so the key id a
// peer will present is derived from the same bytes the row pins.
func pinCert(cert *x509.Certificate) pinnedPeer {
	return pinnedPeer{Cert: cert, KeyID: keyIDForCert(cert.Raw)}
}

func pinCerts(certs []*x509.Certificate) []pinnedPeer {
	pinned := make([]pinnedPeer, 0, len(certs))
	for _, cert := range certs {
		pinned = append(pinned, pinCert(cert))
	}
	return pinned
}

func trustFromExitStore(store *exitStore) admissionTrust {
	trust := make(admissionTrust, len(store.Relays))
	for _, entry := range store.Relays {
		trust[entry.Name] = append(trust[entry.Name], pinCert(entry.Cert))
	}
	return trust
}

// pinnedByKeyID returns the certificate the presented key id names — the one
// trust decision in v7 (d284). The certificate itself never arrives.
func pinnedByKeyID(trust admissionTrust, name, keyID string) *x509.Certificate {
	for _, pinned := range trust[name] {
		if pinned.KeyID == keyID {
			return pinned.Cert
		}
	}
	return nil
}

type untrustedPeerError struct {
	Name string
	Key  string
}

func (u *untrustedPeerError) Error() string {
	return "untrusted peer key for " + u.Name
}

type admissionResult struct {
	Name  string
	Cert  *x509.Certificate
	Nonce []byte
}

var errAdmission = errors.New("channel admission failed")

// validateRelayAdmission checks one request: a valid proof from a principal
// whose certificate the presented key id names. The peer name is the local
// principal the proof must bind.
func validateRelayAdmission(eKey, eAuth []string, trust admissionTrust, peerName string, replay *nonceRing) (admissionResult, error) {
	keyID, err := parseKeyIDHeader(eKey)
	if err != nil {
		return admissionResult{}, fmt.Errorf("%w: %s: %w", errAdmission, eKeyHeader, err)
	}
	env, err := parseEAuthHeader(eAuth)
	if err != nil {
		return admissionResult{}, fmt.Errorf("%w: %s: %w", errAdmission, eRelayAuthHeader, err)
	}
	pinned := pinnedByKeyID(trust, env.Name, keyID)
	if pinned == nil {
		return admissionResult{}, fmt.Errorf("%w: %w", errAdmission, &untrustedPeerError{Name: env.Name, Key: keyID})
	}
	// Reject a captured proof before verifying its signature, so a replay
	// cannot spend CPU on the Funnel-public face.
	if replay.seenNonce(env.Nonce) {
		return admissionResult{}, fmt.Errorf("%w: replayed relay proof", errAdmission)
	}
	if _, err := verifyRelayAuth(eAuth[0], pinned.PublicKey, env.Name, peerName); err != nil {
		return admissionResult{}, fmt.Errorf("%w: %w", errAdmission, err)
	}
	if !replay.consume(env.Nonce) {
		return admissionResult{}, fmt.Errorf("%w: replayed relay proof", errAdmission)
	}
	return admissionResult{Name: env.Name, Cert: pinned, Nonce: env.Nonce}, nil
}

// validateExitAdmission verifies the exit's proof of the same exchange. The
// relay's nonce is the binding: a captured exit proof cannot answer a later
// request even if its signature and pinned key are genuine.
func validateExitAdmission(eKey, eAuth []string, trust admissionTrust, exitName, relayName string, relayNonce []byte, replay *nonceRing) error {
	keyID, err := parseKeyIDHeader(eKey)
	if err != nil {
		return fmt.Errorf("%w: %s: %w", errAdmission, eKeyHeader, err)
	}
	env, err := parseEAuthHeader(eAuth)
	if err != nil {
		return fmt.Errorf("%w: %s: %w", errAdmission, eExitAuthHeader, err)
	}
	pinned := pinnedByKeyID(trust, env.Name, keyID)
	if pinned == nil {
		// The key id names no pinned row, so the hint keeps the name the
		// envelope claimed; it grants nothing (d236).
		return fmt.Errorf("%w: %w", errAdmission, &untrustedPeerError{Name: env.Name, Key: keyID})
	}
	if env.Name != exitName {
		return fmt.Errorf("%w: exit proof names another principal", errAdmission)
	}
	if replay.seenNonce(env.Nonce) {
		return fmt.Errorf("%w: replayed exit proof", errAdmission)
	}
	nonce, err := verifyExitAuth(eAuth[0], pinned.PublicKey, exitName, relayName, relayNonce)
	if err != nil {
		return fmt.Errorf("%w: %w", errAdmission, err)
	}
	if !replay.consume(nonce) {
		return fmt.Errorf("%w: replayed exit proof", errAdmission)
	}
	return nil
}

// admissionResponse is the exit half of the blind exchange, carried on every
// authenticated response: one proof bound to this request's relay nonce.
func admissionResponse(priv crypto.Signer, principal string, selfDER []byte, result *admissionResult) (http.Header, error) {
	return channelResponseHeaders(priv, principal, result.Name, result.Nonce, selfDER)
}

// verifyExitResponse is the relay half of one exchange, over the pinned set of
// the exit this config selected (a staged rotation pins both rows). A well-formed
// key id that names no pinned row still earns the operator hint; a malformed
// one does not.
func (c *relayConfig) verifyExitResponse(hdr http.Header, relayNonce []byte) error {
	err := validateExitAdmission(
		hdr.Values(eKeyHeader), hdr.Values(eExitAuthHeader),
		c.admission, c.peerName, c.store.Principal, relayNonce, c.replay,
	)
	if err != nil {
		if untrusted, ok := errors.AsType[*untrustedPeerError](err); ok {
			// Same aid-not-verdict rule as the exit's hint (tunnelserver.go):
			// a failed write costs the operator the hint, never the refusal.
			if hintErr := logSeenHost(roleRelay, c.tunnelURL.Host, untrusted.Name, untrusted.Key); hintErr != nil {
				logLine(sevWarn, "[estige] seen_hosts: %v", hintErr)
			}
		}
		return err
	}
	return nil
}

// channelRequestHeaders builds the relay's admission headers. A fresh nonce
// must be drawn for every exchange; reusing one is a replay, not a retry.
func channelRequestHeaders(priv crypto.Signer, principal, peerName string, certDER []byte) (http.Header, []byte, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, nil, fmt.Errorf("draw relay nonce: %w", err)
	}
	token, err := mintRelayAuth(priv, principal, peerName, nonce[:])
	if err != nil {
		return nil, nil, err
	}
	headers := make(http.Header)
	headers.Set(eRelayAuthHeader, token)
	headers.Set(eKeyHeader, keyIDForCert(certDER))
	return headers, nonce[:], nil
}

// channelResponseHeaders builds the exit's proof and the key id of the
// certificate it signs with.
func channelResponseHeaders(priv crypto.Signer, principal, peerName string, relayNonce []byte, certDER []byte) (http.Header, error) {
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, fmt.Errorf("draw exit nonce: %w", err)
	}
	token, err := mintExitAuth(priv, principal, peerName, nonce[:], relayNonce)
	if err != nil {
		return nil, err
	}
	headers := make(http.Header)
	headers.Set(eExitAuthHeader, token)
	headers.Set(eKeyHeader, keyIDForCert(certDER))
	return headers, nil
}
