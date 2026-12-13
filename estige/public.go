// public.go — estige public: print the config entry for an existing host key
// (d132/d236).
//
// The mirror of ssh-keygen -y: point it at a private key and it prints the
// same certificate row keygen did. The certificate is derived material, so a
// missing or altered .crt is a hard error — silently minting a fresh one here
// would change the pin the peer holds.
package main

import (
	"bytes"
	"crypto/x509"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
)

func runPublic(args []string) {
	log.SetFlags(0)
	fs := flag.NewFlagSet("public", flag.ExitOnError)
	fs.Usage = func() { verbUsage(fs, "public") }
	keyFile := fs.String("f", "", "private key file (PKCS#8 DER: ML-DSA-65 or Ed25519)")
	_ = fs.Parse(args)
	if *keyFile == "" {
		log.Fatalf("[estige] public: pass -f <private-key-file>")
	}
	entry, err := publicEntryFromKeyFile(*keyFile)
	if err != nil {
		log.Fatalf("[estige] public: %v", err)
	}
	writePrincipalEntry(entry)
}

// publicEntryFromKeyFile reads one PKCS#8 host key and derives its {name,
// public} entry. The principal is the file's basename minus .der, the same rule
// keygen names by (docs/d132), so deriving never needs a second field to say
// whose key it is.
func publicEntryFromKeyFile(path string) (principalEntry, error) {
	der, err := os.ReadFile(path)
	if err != nil {
		return principalEntry{}, err
	}
	priv, err := parseHostKey(der)
	if err != nil {
		return principalEntry{}, fmt.Errorf("%s: %w", path, err)
	}
	name := strings.TrimSuffix(filepath.Base(path), keygenPrivSuffix)
	if err := validPrincipal(name); err != nil {
		return principalEntry{}, fmt.Errorf("%s: %w", path, err)
	}
	certDER, err := os.ReadFile(strings.TrimSuffix(path, keygenPrivSuffix) + keygenCertSuffix)
	if err != nil {
		return principalEntry{}, fmt.Errorf("%s: %w", path, err)
	}
	cert, err := parsePrincipalCertificate(certDER)
	if err != nil {
		return principalEntry{}, fmt.Errorf("%s: %w", path, err)
	}
	keySPKI, err := x509.MarshalPKIXPublicKey(priv.Public())
	if err != nil {
		return principalEntry{}, fmt.Errorf("%s: %w", path, err)
	}
	certSPKI, err := x509.MarshalPKIXPublicKey(cert.PublicKey)
	if err != nil {
		return principalEntry{}, fmt.Errorf("%s: %w", path, err)
	}
	if !bytes.Equal(keySPKI, certSPKI) {
		return principalEntry{}, fmt.Errorf("%s does not carry this host key", path)
	}
	return principalEntryForCert(name, certDER), nil
}
