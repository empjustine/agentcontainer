// chain.go — the single-use evaluation wrapper (d304).
//
// WHY the wrapper mints one credential per evaluation: standalone `-mode relay`
// implies a trusted machine (loopback is its boundary, VPN-R23), but a security
// wrapper that chains one evaluation shares that host with other processes. A
// short-lived random credential in the child's env gives that evaluation the
// only usable route to the relay; everything else on loopback gets the same
// camouflage 404 as the exit's public face, and the credential dies with the
// child. Single use is per evaluation, not per HTTP request — a chained tool
// makes many requests inside its own evaluation.
package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
)

// chainCredentialSize is 128 bits of randomness per half: unguessable within
// an evaluation's lifetime, and base64url so it needs no escaping in a URL.
const chainCredentialSize = 16

type chainCredential struct {
	user string
	pass string
}

func newChainCredential() (chainCredential, error) {
	var user, pass [chainCredentialSize]byte
	if _, err := rand.Read(user[:]); err != nil {
		return chainCredential{}, err
	}
	if _, err := rand.Read(pass[:]); err != nil {
		return chainCredential{}, err
	}
	return chainCredential{
		user: base64.RawURLEncoding.EncodeToString(user[:]),
		pass: base64.RawURLEncoding.EncodeToString(pass[:]),
	}, nil
}

func (c *chainCredential) matches(user, pass string) bool {
	if c == nil {
		return false
	}
	u := subtle.ConstantTimeCompare([]byte(user), []byte(c.user))
	p := subtle.ConstantTimeCompare([]byte(pass), []byte(c.pass))
	return u&p == 1
}

// basicOK accepts only Basic credentials matching this evaluation's tuple.
// Anything else — missing, wrong scheme, wrong tuple, malformed base64 — is
// refused without an oracle that distinguishes the reason.
func (c *chainCredential) basicOK(value string) bool {
	scheme, encoded, ok := strings.Cut(value, " ")
	if !ok || scheme != "Basic" {
		return false
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return false
	}
	user, pass, ok := strings.Cut(string(raw), ":")
	return ok && c.matches(user, pass)
}

// runChain is the `estige chain -- <command> [args...]` verb: one evaluation,
// one credential, both listeners bound on ephemeral loopback ports.
func runChain(args []string) {
	if len(args) < 2 || args[0] != "--" {
		fatalLine("[estige] usage: estige chain -- <command> [args...]")
	}
	cred, err := newChainCredential()
	if err != nil {
		fatalLine("[estige] chain credential: %v", err)
	}
	cfg, err := relayConfigFromEnv("127.0.0.1:0", "127.0.0.1:0", "", false, false)
	if err != nil {
		if errors.Is(err, errSelfChained) {
			logLine(sevError, "[vpn-relay] %v", err)
			os.Exit(exitSelfChain)
		}
		fatalLine("[vpn-relay] %v", err)
	}
	cfg.credential = &cred
	runCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	lc := new(net.ListenConfig)
	httpLn, err := lc.Listen(runCtx, "tcp", "127.0.0.1:0")
	if err != nil {
		fatalLine("[estige] chain http listener: %v", err)
	}
	socksLn, err := lc.Listen(runCtx, "tcp", "127.0.0.1:0")
	if err != nil {
		_ = httpLn.Close()
		fatalLine("[estige] chain socks5 listener: %v", err)
	}
	cfg.proxyListen, cfg.socksListen = httpLn, socksLn
	relayDone := make(chan error, 1)
	go func() { relayDone <- runRelayNode(runCtx, cfg) }()

	cmd := exec.CommandContext(runCtx, args[1], args[2:]...)
	cmd.Env = chainChildEnv(httpLn.Addr().String(), socksLn.Addr().String(), cred)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	runErr := cmd.Run()
	// The credential is single use: close the listeners and drain the relay
	// before wiping the tuple, so no handler can read it mid-revoke.
	stop()
	if relayErr := <-relayDone; relayErr != nil {
		logLine(sevWarn, "[estige] chain relay: %v", relayErr)
	}
	cred.revoke()
	shutdownOTel()
	if runErr != nil {
		fatalLine("[estige] chain child: %v", runErr)
	}
}

// revoke wipes the in-memory tuple once the evaluation ends. The process exits
// immediately after, so this is defence in depth rather than the boundary —
// closing the listeners is what actually stops the credential from being used.
func (c *chainCredential) revoke() {
	c.user, c.pass = "", ""
}

// chainChildEnv replaces the inherited proxy env (including the relay's own
// upstream chain variables) with the evaluation's credentialed loopback
// spelling, in both cases, and the fixed NO_PROXY set. The credential lives
// only here — never in argv, logs, or the store.
func chainChildEnv(proxyAddr, socksAddr string, cred chainCredential) []string {
	env := make([]string, 0, len(os.Environ())+len(chainEnvVars)+9)
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if chainProxyVar(key) {
			continue
		}
		env = append(env, entry)
	}
	for _, line := range proxyEnvLines(proxyAddr, socksAddr, &cred) {
		// proxyEnvLines renders shell assignments for eval; exec.Cmd.Env
		// takes plain KEY=value pairs, with the quoting removed.
		key, val, _ := strings.Cut(strings.TrimPrefix(line, "export "), "=")
		val = strings.TrimSuffix(strings.TrimPrefix(val, "'"), "'")
		env = append(env, key+"="+val)
	}
	return env
}

func chainProxyVar(key string) bool {
	for _, name := range chainEnvVars {
		if strings.EqualFold(key, name) || key == "NO_PROXY" || key == "no_proxy" || key == "NODE_USE_ENV_PROXY" {
			return true
		}
	}
	return false
}
