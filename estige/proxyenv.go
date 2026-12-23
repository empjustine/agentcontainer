package main

import (
	"flag"
	"fmt"
	"strings"
)

// proxyEnvNoProxy is the fixed always-direct set: loopback for host-local
// services, and the package-registry and toolchain download hosts whose mass
// transfers must stay off the relay's bandwidth-limited path (docs/d300,
// docs/d303). Entries are exact hostnames; inherited host entries stay out.
var proxyEnvNoProxy = []string{
	"127.0.0.1", localhostName, "::1",
	"registry.npmjs.org", "github.com", "release-assets.githubusercontent.com", "nodejs.org",
	"mise-versions.jdx.dev", "mise-java.jdx.dev",
	"dl.google.com", "go.dev", "proxy.golang.org", "sum.golang.org",
	"archive.apache.org", "repo.maven.apache.org",
	"pypi.org", "files.pythonhosted.org",
}

// runProxyEnv is the d095 CHAIN STEP, now a binary verb: print the loopback
// proxy spelling as shell assignments so an operator's shell can
//
//	eval "$(estige proxy-env)"
//
// before starting a client. It starts no process and probes no readiness —
// the relay is a host service (estige-relay.service / the runit service), and
// its own upstream chain is read from the ambient env BEFORE this spelling is
// printed (self-chain refusal lives in relayConfigFromEnv).
func runProxyEnv(args []string) {
	fs := flag.NewFlagSet("proxy-env", flag.ExitOnError)
	fs.Usage = func() { verbUsage(fs, "proxy-env") }
	proxyAddr := fs.String("proxy-listen", "127.0.0.1:3128", "relay role: loopback HTTP CONNECT listener")
	socksAddr := fs.String("socks-listen", "127.0.0.1:1080", "relay role: loopback SOCKS5 listener")
	_ = fs.Parse(args)

	for _, line := range proxyEnvLines(*proxyAddr, *socksAddr, nil) {
		fmt.Println(line)
	}
}

// proxyEnvLines returns `export KEY='value'` lines: evaluated in the operator's
// shell, the spelling must reach the child process, and a plain assignment
// would not. Values are single-quoted so a URL never undergoes shell expansion.
// A non-nil credential embeds one evaluation's single-use userinfo in both URL
// legs (estige chain, d304); standalone server mode passes nil.
//
// WHY every conventional variable is printed in BOTH cases (docs/d130): there
// is no agreed case for them — curl and wget disagree on which they read for
// an http:// URL — so exporting one spelling hands any child reading the other
// a DIRECT dial past the kill switch (VPN-R26). The table below is the one
// source of both spellings, so they cannot drift apart.
func proxyEnvLines(proxyAddr, socksAddr string, cred *chainCredential) []string {
	userinfo := ""
	if cred != nil {
		userinfo = cred.user + ":" + cred.pass + "@"
	}
	httpURL := "http://" + userinfo + proxyAddr
	noProxy := strings.Join(proxyEnvNoProxy, ",")

	// WHY socks5h and not socks5 (docs/d130): the relay's SOCKS listener
	// refuses a literal-IP target because the exit node owns resolution and
	// pinning (VPN-R22), and socks5:// is exactly the spelling that makes a
	// client resolve first and send the refused ATYP. socks5h keeps the name
	// on the wire, which is also what VPN-R24 asks the client to offer.
	conventional := []struct{ name, value string }{
		{envHTTPProxy, httpURL},
		{envHTTPSProxy, httpURL},
		{"ALL_PROXY", "socks5h://" + userinfo + socksAddr},
		{"NO_PROXY", noProxy},
	}

	lines := make([]string, 0, 2*len(conventional)+1)
	for _, v := range conventional {
		lines = append(lines, shellAssignment(v.name, v.value), shellAssignment(strings.ToLower(v.name), v.value))
	}
	// NODE_USE_ENV_PROXY is node's own switch, not a conventional variable: it
	// has no lowercase form, and node ignores the proxy variables entirely
	// without it — so it is part of the spelling, not an extra knob (docs/d095).
	return append(lines, shellAssignment("NODE_USE_ENV_PROXY", "1"))
}

func shellAssignment(key, value string) string {
	return "export " + key + "=" + shellQuote(value)
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}
