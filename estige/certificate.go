// certificate.go — the v5 host certificate and its wire spelling (d236).
//
// WHY the certificate travels in its own header: d236 keeps the blind token's
// four-segment grammar fixed, and a truncated token blob would deny service to
// every peer behind a size-capped reverse proxy.
package main

import (
	"crypto"
	"crypto/ed25519"
	"crypto/mldsa"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"time"
)

const (
	channelName       = "estige"
	channelBackdate   = 24 * time.Hour
	channelValidYears = 15
	ePubHeader        = "E-Pub"
)

var errEPubCardinality = errors.New(ePubHeader + " must appear exactly once")

// validateHostKey is the one place the accepted identity algorithms are named:
// Ed25519, kept for the rotation window v5 stores still carry, and ML-DSA-65,
// which d284 makes the generation's identity. Anything else is refused at mint
// and at parse, so no store row can hold a key the proof layer cannot use.
func validateHostKey(pub crypto.PublicKey) error {
	switch key := pub.(type) {
	case ed25519.PublicKey:
		if len(key) != ed25519.PublicKeySize {
			return fmt.Errorf("host key is a %d-byte Ed25519 public key", len(key))
		}
	case *mldsa.PublicKey:
		if key.Parameters() != mldsa.MLDSA65() {
			return fmt.Errorf("host key is %s; this generation mints and accepts ML-DSA-65", key.Parameters())
		}
	default:
		return fmt.Errorf("host key is %T, not Ed25519 or ML-DSA-65", pub)
	}
	return nil
}

// parseHostKey reads a PKCS#8 host key and checks its algorithm. The store
// loader and `estige public` both derive the peer-facing certificate from the
// signed key, so the check lives here rather than in either caller.
func parseHostKey(der []byte) (crypto.Signer, error) {
	parsed, err := x509.ParsePKCS8PrivateKey(der)
	if err != nil {
		return nil, fmt.Errorf("not a PKCS#8 private key: %w", err)
	}
	signer, ok := parsed.(crypto.Signer)
	if !ok {
		return nil, fmt.Errorf("%T is not a signer", parsed)
	}
	if err := validateHostKey(signer.Public()); err != nil {
		return nil, err
	}
	return signer, nil
}

// mintPrincipalCertificate derives a self-signed channel certificate from priv.
// The subject is empty, the only name is the fixed SAN, and the private key
// never leaves the caller.
func mintPrincipalCertificate(priv crypto.Signer, now time.Time) ([]byte, error) {
	if priv == nil {
		return nil, errors.New("host key is missing")
	}
	pub := priv.Public()
	if err := validateHostKey(pub); err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, fmt.Errorf("certificate serial: %w", err)
	}
	if serial.Sign() == 0 {
		serial.SetInt64(1)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          serial,
		NotBefore:             now.Add(-channelBackdate),
		NotAfter:              now.AddDate(channelValidYears, 0, 0),
		DNSNames:              []string{channelName},
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, priv)
	if err != nil {
		return nil, fmt.Errorf("create host certificate: %w", err)
	}
	return der, nil
}

// parsePrincipalCertificate accepts only the d236 certificate shape. A valid
// but untrusted certificate is a separate case: the caller logs it instead of
// refusing it here.
func parsePrincipalCertificate(der []byte) (*x509.Certificate, error) {
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, fmt.Errorf("parse certificate: %w", err)
	}
	if len(cert.Subject.ToRDNSequence()) != 0 || len(cert.Issuer.ToRDNSequence()) != 0 {
		return nil, errors.New("certificate name fields must be empty")
	}
	if len(cert.DNSNames) != 1 || cert.DNSNames[0] != channelName {
		return nil, errors.New("certificate must carry exactly one DNS SAN: " + channelName)
	}
	if len(cert.EmailAddresses) != 0 || len(cert.IPAddresses) != 0 || len(cert.URIs) != 0 {
		return nil, errors.New("certificate carries a SAN outside DNS")
	}
	if err := validateHostKey(cert.PublicKey); err != nil {
		return nil, fmt.Errorf("certificate key: %w", err)
	}
	if cert.IsCA || cert.KeyUsage&x509.KeyUsageCertSign != 0 {
		return nil, errors.New("certificate is a CA")
	}
	if !hasEKU(cert, x509.ExtKeyUsageServerAuth) || !hasEKU(cert, x509.ExtKeyUsageClientAuth) {
		return nil, errors.New("certificate needs both server and client usage")
	}
	if cert.NotBefore.Year() <= 1 || cert.NotAfter.Year() <= 1 || !cert.NotAfter.After(cert.NotBefore) {
		return nil, errors.New("certificate validity is missing or inverted")
	}
	if err := cert.CheckSignature(cert.SignatureAlgorithm, cert.RawTBSCertificate, cert.Signature); err != nil {
		return nil, fmt.Errorf("certificate self-signature: %w", err)
	}
	return cert, nil
}

func hasEKU(cert *x509.Certificate, want x509.ExtKeyUsage) bool {
	return slices.Contains(cert.ExtKeyUsage, want)
}

// parseEPubHeader enforces one canonical header value per HTTP exchange.
func parseEPubHeader(values []string) (*x509.Certificate, string, error) {
	if len(values) != 1 {
		return nil, "", fmt.Errorf("%w: got %d", errEPubCardinality, len(values))
	}
	encoded := values[0]
	der, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return nil, "", fmt.Errorf("decode "+ePubHeader+": %w", err)
	}
	if got := base64.RawURLEncoding.EncodeToString(der); got != encoded {
		return nil, "", errors.New(ePubHeader + " is not canonical base64url")
	}
	cert, err := parsePrincipalCertificate(der)
	if err != nil {
		return nil, "", fmt.Errorf("invalid "+ePubHeader+": %w", err)
	}
	return cert, encoded, nil
}

func encodeEPub(der []byte) string {
	return base64.RawURLEncoding.EncodeToString(der)
}
