package main

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/mldsa"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"errors"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"
)

func testHostKey(t *testing.T) ed25519.PrivateKey {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return priv
}

func testMLDSAKey(t *testing.T) *mldsa.PrivateKey {
	t.Helper()
	priv, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatal(err)
	}
	return priv
}

// d284's identity: one ML-DSA-65 key, the same empty-subject self-signed
// certificate shape, and the certificate carries that key back out.
func TestCertificateMintsMLDSAIdentity(t *testing.T) {
	priv := testMLDSAKey(t)
	der, err := mintPrincipalCertificate(priv, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	cert, err := parsePrincipalCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	key, ok := cert.PublicKey.(*mldsa.PublicKey)
	if !ok || key.Parameters() != mldsa.MLDSA65() {
		t.Fatalf("certificate key = %T, want ML-DSA-65", cert.PublicKey)
	}
	if cert.SignatureAlgorithm != x509.MLDSA65 {
		t.Fatalf("signature algorithm = %v, want ML-DSA-65", cert.SignatureAlgorithm)
	}
}

// Only the two accepted algorithms pass the shape check: ML-DSA at another
// parameter set is a different identity, and anything else is not a host key.
func TestCertificateRefusesUnacceptedKeyTypes(t *testing.T) {
	now := time.Now()
	priv44, err := mldsa.GenerateKey(mldsa.MLDSA44())
	if err != nil {
		t.Fatal(err)
	}
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	for name, priv := range map[string]crypto.Signer{
		"ML-DSA-44":   priv44,
		"ECDSA P-256": ecKey,
	} {
		t.Run(name, func(t *testing.T) {
			der := mintTestCert(t, testCertTemplate(now), priv)
			if _, err := parsePrincipalCertificate(der); err == nil {
				t.Fatal("certificate with an unaccepted key type was accepted")
			}
		})
	}
}

func testCertTemplate(now time.Time) *x509.Certificate {
	return &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		NotBefore:             now.Add(-channelBackdate),
		NotAfter:              now.AddDate(channelValidYears, 0, 0),
		DNSNames:              []string{channelName},
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
	}
}

func mintTestCert(t *testing.T, tmpl *x509.Certificate, priv crypto.Signer) []byte {
	t.Helper()
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, priv.Public(), priv)
	if err != nil {
		t.Fatal(err)
	}
	return der
}

func TestMintPrincipalCertificateShape(t *testing.T) {
	priv := testHostKey(t)
	now := time.Date(2026, time.November, 21, 12, 0, 0, 0, time.UTC)
	der, err := mintPrincipalCertificate(priv, now)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := parsePrincipalCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	if len(cert.Subject.ToRDNSequence()) != 0 || len(cert.Issuer.ToRDNSequence()) != 0 {
		t.Fatalf("name fields are not empty: subject=%q issuer=%q", cert.Subject, cert.Issuer)
	}
	if len(cert.DNSNames) != 1 || cert.DNSNames[0] != channelName {
		t.Fatalf("SANs = %v", cert.DNSNames)
	}
	if !hasEKU(cert, x509.ExtKeyUsageServerAuth) || !hasEKU(cert, x509.ExtKeyUsageClientAuth) {
		t.Fatalf("EKUs = %v", cert.ExtKeyUsage)
	}
	if cert.IsCA || cert.KeyUsage&x509.KeyUsageCertSign != 0 {
		t.Fatal("certificate is marked as a CA")
	}
	if !cert.NotBefore.Equal(now.Add(-channelBackdate)) || !cert.NotAfter.Equal(now.AddDate(channelValidYears, 0, 0)) {
		t.Fatalf("validity = %s .. %s", cert.NotBefore, cert.NotAfter)
	}
	pub, ok := cert.PublicKey.(ed25519.PublicKey)
	wantPub, pubOK := priv.Public().(ed25519.PublicKey)
	if !ok || !pubOK || !bytes.Equal(pub, wantPub) {
		t.Fatal("certificate does not carry the host public key")
	}
}

func TestParsePrincipalCertificateRejects(t *testing.T) {
	priv := testHostKey(t)
	now := time.Date(2026, time.November, 21, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name   string
		mutate func(*x509.Certificate)
		tamper bool
	}{
		{"no san", func(c *x509.Certificate) { c.DNSNames = nil }, false},
		{"wrong san", func(c *x509.Certificate) { c.DNSNames = []string{"other"} }, false},
		{"extra san", func(c *x509.Certificate) { c.DNSNames = append(c.DNSNames, "other") }, false},
		{"ip san", func(c *x509.Certificate) { c.IPAddresses = []net.IP{net.ParseIP("127.0.0.1")} }, false},
		{"subject", func(c *x509.Certificate) { c.Subject = pkix.Name{CommonName: channelName} }, false},
		{"ca", func(c *x509.Certificate) { c.IsCA = true; c.KeyUsage |= x509.KeyUsageCertSign }, false},
		{"one eku", func(c *x509.Certificate) { c.ExtKeyUsage = []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth} }, false},
		{"no validity", func(c *x509.Certificate) { c.NotBefore, c.NotAfter = time.Time{}, time.Time{} }, false},
		{"bad signature", func(*x509.Certificate) {}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tmpl := testCertTemplate(now)
			tc.mutate(tmpl)
			der := mintTestCert(t, tmpl, priv)
			if tc.tamper {
				der[len(der)-1] ^= 0x40
			}
			if _, err := parsePrincipalCertificate(der); err == nil {
				t.Fatal("invalid certificate accepted")
			}
		})
	}
}

func TestCertField(t *testing.T) {
	priv := testHostKey(t)
	der, err := mintPrincipalCertificate(priv, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	valid := encodeCert(der)
	cert, encoded, err := parseCertField([]string{valid})
	if err != nil {
		t.Fatal(err)
	}
	if encoded != valid || cert.DNSNames[0] != channelName {
		t.Fatal("valid store value did not round-trip")
	}
	for _, values := range [][]string{nil, {}, {valid, valid}} {
		if _, _, err := parseCertField(values); !errors.Is(err, errCertCardinality) {
			t.Fatalf("values %v: got %v", values, err)
		}
	}
	if _, _, err := parseCertField([]string{valid + "="}); err == nil {
		t.Fatal("padded base64url accepted")
	}
}

// d284's wire value: 32 bytes of SHA-256 in unpadded base64url, one value per
// exchange, refused before any store lookup when it cannot be one.
func TestKeyIDHeader(t *testing.T) {
	der, err := mintPrincipalCertificate(testHostKey(t), time.Now())
	if err != nil {
		t.Fatal(err)
	}
	valid := keyIDForCert(der)
	if len(valid) != 43 {
		t.Fatalf("key id is %d characters, want 43", len(valid))
	}
	got, err := parseKeyIDHeader([]string{valid})
	if err != nil || got != valid {
		t.Fatalf("key id round-trip = %q, %v", got, err)
	}
	for _, values := range [][]string{nil, {}, {valid, valid}} {
		if _, err := parseKeyIDHeader(values); !errors.Is(err, errKeyCardinality) {
			t.Fatalf("values %v: got %v", values, err)
		}
	}
	for _, value := range []string{"", "not-a-key-id", valid + "=", valid[:len(valid)-1], valid + "A"} {
		if _, err := parseKeyIDHeader([]string{value}); err == nil {
			t.Fatalf("key id %q accepted", value)
		}
	}
	// A 43-character spelling that decodes to the same 32 bytes is refused
	// only by the canonical-form check: the last character carries four
	// significant bits, and Go's decoder accepts the two unused ones being
	// non-zero. Without this case that check could be deleted unnoticed.
	raw, err := base64.RawURLEncoding.DecodeString(valid)
	if err != nil {
		t.Fatal(err)
	}
	alphabet := "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	last := strings.IndexByte(alphabet, valid[len(valid)-1])
	if last < 0 {
		t.Fatalf("unexpected key id alphabet: %q", valid)
	}
	nonCanonical := valid[:len(valid)-1] + string(alphabet[last^1])
	sameBytes, err := base64.RawURLEncoding.DecodeString(nonCanonical)
	if err != nil || !bytes.Equal(sameBytes, raw) {
		t.Fatalf("the alternate spelling does not decode to the same id: %v", err)
	}
	if _, err := parseKeyIDHeader([]string{nonCanonical}); err == nil {
		t.Fatal("non-canonical key id accepted")
	}
}

func TestSameKeyRemintDoesNotVerify(t *testing.T) {
	priv := testHostKey(t)
	now := time.Now()
	oldDER := mintTestCert(t, testCertTemplate(now), priv)
	oldCert, err := parsePrincipalCertificate(oldDER)
	if err != nil {
		t.Fatal(err)
	}
	freshTmpl := testCertTemplate(now)
	freshTmpl.SerialNumber = big.NewInt(2)
	freshTmpl.NotAfter = now.AddDate(channelValidYears, 0, 0)
	freshDER := mintTestCert(t, freshTmpl, priv)
	freshCert, err := parsePrincipalCertificate(freshDER)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(oldCert)
	if _, err := freshCert.Verify(x509.VerifyOptions{Roots: roots, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}); err == nil {
		t.Fatal("same-key re-mint verified against the old pin")
	}
}
