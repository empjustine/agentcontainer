package main

// relaychain_test.go — docs/d094 acceptance: the tunnel leg chains through
// the conventional proxy environment variables, the chain is a BLIND TCP
// tunnel (the proxy records a CONNECT/SOCKS hop to the tunnel host and
// never a credential), bad chain config refuses startup before any bind,
// and the ladder still rides whole through a chain (D here; the ALPN probe
// covers C's leg; E's transport shares the same dial).

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// clearChainEnv empties every chain variable through t.Setenv (restore on
// cleanup, no ambient leakage into or out of the case).
func clearChainEnv(t *testing.T) {
	t.Helper()
	for _, v := range chainEnvVars {
		t.Setenv(v, "")
	}
}

// chainFromEnv resolves the chain exactly as production does — the chain
// parser fed by env, for one tunnel-URL scheme.
func chainFromEnv(t *testing.T, tunnelScheme string, env map[string]string) (*chainProxy, error) {
	t.Helper()
	clearChainEnv(t)
	for k, v := range env {
		t.Setenv(k, v)
	}
	return relayChainFromEnv(&url.URL{Scheme: tunnelScheme})
}

func TestRelayChainFromEnvPrecedence(t *testing.T) {
	for _, tc := range []struct {
		name   string
		scheme string
		env    map[string]string
		kind   string
		addr   string
		errIs  string
	}{
		{name: "nothing set is direct", scheme: "wss", kind: ""},
		{name: "SOCKS_SERVER bare host:port", scheme: "wss",
			env:  map[string]string{"SOCKS_SERVER": "gate.corp:1081"},
			kind: "socks5", addr: "gate.corp:1081"},
		{name: "SOCKS_SERVER default port", scheme: "ws",
			env:  map[string]string{"SOCKS_SERVER": "gate.corp"},
			kind: "socks5", addr: "gate.corp:1080"},
		{name: "SOCKS_VERSION=5 explicit", scheme: "wss",
			env:  map[string]string{"SOCKS_SERVER": "gate:1080", "SOCKS_VERSION": "5"},
			kind: "socks5", addr: "gate:1080"},
		{name: "SOCKS_VERSION=4 refuses", scheme: "wss",
			env:   map[string]string{"SOCKS_SERVER": "gate:1080", "SOCKS_VERSION": "4"},
			errIs: "SOCKS_VERSION"},
		{name: "SOCKS_SERVER beats https_proxy", scheme: "wss",
			env:  map[string]string{"SOCKS_SERVER": "gate:1080", "https_proxy": "http://corp:3128"},
			kind: "socks5", addr: "gate:1080"},
		{name: "https_proxy matches a wss tunnel", scheme: "wss",
			env:  map[string]string{"https_proxy": "http://corp:3128"},
			kind: "http", addr: "corp:3128"},
		{name: "http_proxy matches a ws tunnel", scheme: "ws",
			env:  map[string]string{"http_proxy": "http://corp:3128", "https_proxy": "http://wrong:1"},
			kind: "http", addr: "corp:3128"},
		{name: "uppercase spelling works", scheme: "wss",
			env:  map[string]string{"HTTPS_PROXY": "http://corp:3128"},
			kind: "http", addr: "corp:3128"},
		{name: "ALL_PROXY fallback", scheme: "wss",
			env:  map[string]string{"ALL_PROXY": "socks5://gate:1080"},
			kind: "socks5", addr: "gate:1080"},
		{name: "scheme-less value means http", scheme: "ws",
			env:  map[string]string{"all_proxy": "corp:3128"},
			kind: "http", addr: "corp:3128"},
		{name: "socks5h is the socks5 kind", scheme: "wss",
			env:  map[string]string{"ALL_PROXY": "socks5h://gate:1080"},
			kind: "socks5", addr: "gate:1080"},
		{name: "userinfo on a loopback proxy is allowed", scheme: "wss",
			env:  map[string]string{"ALL_PROXY": "http://user:secret@127.0.0.1:3128"},
			kind: "http", addr: "127.0.0.1:3128"},
		{name: "userinfo on a remote proxy refuses", scheme: "wss",
			env:   map[string]string{"ALL_PROXY": "http://user:secret@corp:3128"},
			errIs: "loopback proxy"},
		{name: "socks5 userinfo on a remote proxy refuses", scheme: "wss",
			env:   map[string]string{"SOCKS_SERVER": "socks5://u:p@gate:1080"},
			errIs: "loopback proxy"},
		{name: "https-to-the-proxy refuses", scheme: "wss",
			env:   map[string]string{"ALL_PROXY": "https://corp:3128"},
			errIs: "scheme must be"},
		{name: "socks4 refuses", scheme: "wss",
			env:   map[string]string{"ALL_PROXY": "socks4://gate:1080"},
			errIs: "scheme must be"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, err := chainFromEnv(t, tc.scheme, tc.env)
			if tc.errIs != "" {
				if err == nil || !strings.Contains(err.Error(), tc.errIs) {
					t.Fatalf("err=%v, want containing %q", err, tc.errIs)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if tc.kind == "" {
				if c != nil {
					t.Fatalf("want no chain, got %+v", c)
				}
				return
			}
			if c.kind != tc.kind || c.addr != tc.addr {
				t.Fatalf("chain=%+v, want kind=%s addr=%s", c, tc.kind, tc.addr)
			}
			if tc.env["ALL_PROXY"] == "http://user:secret@127.0.0.1:3128" {
				if c.user != "user" || c.pass != "secret" {
					t.Fatalf("userinfo not parsed: %+v", c)
				}
			}
		})
	}
}

func TestChainProxyCredentialErrorsAreRedacted(t *testing.T) {
	_, err := parseChainProxy("http://user:secret@corp:3128")
	if err == nil {
		t.Fatal("expected the remote-userinfo refusal")
	}
	if !strings.Contains(err.Error(), "loopback proxy") {
		t.Fatalf("err=%v, want the loopback refusal", err)
	}
	if strings.Contains(err.Error(), "secret") || strings.Contains(err.Error(), "user:") {
		t.Fatalf("err=%v echoes proxy credentials", err)
	}
}

func TestTunnelTLSConfigIsTLS13Only(t *testing.T) {
	c := tunnelTLSConfig("edge.example", []string{"h2"}, false)
	if c.MinVersion != tls.VersionTLS13 {
		t.Errorf("MinVersion=%x, want TLS 1.3", c.MinVersion)
	}
	if c.ServerName != "edge.example" || len(c.NextProtos) != 1 || c.NextProtos[0] != "h2" || c.InsecureSkipVerify {
		t.Errorf("config=%+v, want the shared tunnel shape", c)
	}
}

// TestRelayChainBadConfigRefusesStartup pins the VPN-R26 shape: the error
// surfaces through the ONE config path, before any bind.
func TestRelayChainBadConfigRefusesStartup(t *testing.T) {
	clearChainEnv(t)
	writeTestRelayJSON(t, "wss://example.invalid:8443/vpn")
	t.Setenv("SOCKS_SERVER", "gate:1080")
	t.Setenv("SOCKS_VERSION", "4a")
	if _, err := relayConfigFromEnv(freeLoopbackAddr(t), freeLoopbackAddr(t), "", false, false); err == nil || !strings.Contains(err.Error(), "SOCKS_VERSION") {
		t.Fatalf("err=%v, want the SOCKS_VERSION refusal from relayConfigFromEnv", err)
	}
}

// ---------------------------------------------------------------------------
// Chain proxy fixtures — the recorded view of a chained deployment
// ---------------------------------------------------------------------------

// chainHop is one recorded chain handshake: the authority the proxy was
// asked to open and every header it was given.
type chainHop struct {
	target string
	header http.Header
}

// newCONNECTChainProxy is an RFC 9110 CONNECT proxy that records each hop
// and tunnels bytes untouched — the corporate-proxy deployment shape
// docs/d094 exists for.
func newCONNECTChainProxy(t *testing.T) (string, func() []chainHop) {
	t.Helper()
	var mu sync.Mutex
	var hops []chainHop
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "want CONNECT", http.StatusMethodNotAllowed)
			return
		}
		mu.Lock()
		hops = append(hops, chainHop{target: r.Host, header: r.Header.Clone()})
		mu.Unlock()
		up, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(r.Context(), "tcp", r.Host)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		conn, brw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			up.Close()
			return
		}
		if _, err := brw.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			up.Close()
			conn.Close()
			return
		}
		_ = brw.Flush()
		go func() { _, _ = io.Copy(up, conn); up.Close(); conn.Close() }()
		go func() { _, _ = io.Copy(conn, up); conn.Close(); up.Close() }()
	}))
	t.Cleanup(srv.Close)
	return srv.URL, func() []chainHop {
		mu.Lock()
		defer mu.Unlock()
		return append([]chainHop(nil), hops...)
	}
}

// newSOCKS5ChainProxy is an RFC 1928/1929 SOCKS5 proxy that records each
// CONNECT's authority. requireAuth forces the username/password method so
// the RFC 1929 client path gets exercised.
func newSOCKS5ChainProxy(t *testing.T, requireAuth bool) (string, func() []string) {
	t.Helper()
	ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	var mu sync.Mutex
	var targets []string
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
				up, ok := socks5FixtureHandshake(conn, requireAuth, func(target string) {
					mu.Lock()
					targets = append(targets, target)
					mu.Unlock()
				})
				if !ok {
					conn.Close()
					return
				}
				_ = conn.SetDeadline(time.Time{})
				go func() { _, _ = io.Copy(up, conn); up.Close(); conn.Close() }()
				go func() { _, _ = io.Copy(conn, up); conn.Close(); up.Close() }()
			}()
		}
	}()
	return ln.Addr().String(), func() []string {
		mu.Lock()
		defer mu.Unlock()
		return append([]string(nil), targets...)
	}
}

// chainFetch opens one local CONNECT and pulls one response through the
// relay, with its own body string.
func chainFetch(t *testing.T, httpAddr, targetHost string, upPort uint16) {
	t.Helper()
	conn := rawDial(t, httpAddr)
	defer conn.Close()
	mustWrite(t, conn, "CONNECT "+targetHost+":"+strconv.Itoa(int(upPort))+" HTTP/1.1\r\nHost: "+targetHost+":"+strconv.Itoa(int(upPort))+"\r\n\r\n"+
		"GET /chain HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n")
	br := bufio.NewReader(conn)
	status, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("CONNECT status: %v", err)
	}
	if !strings.Contains(status, " 200 ") {
		t.Fatalf("CONNECT refused: %q", strings.TrimSpace(status))
	}
	resp := readHTTPResponse(t, br)
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != "hello-chain" || resp.Header.Get("X-Upstream") != "yes" {
		t.Fatalf("status=%d body=%q upstream-header=%q", resp.StatusCode, body, resp.Header.Get("X-Upstream"))
	}
}

func newChainUpstream(t *testing.T) *httptest.Server {
	t.Helper()
	return newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Upstream", "yes")
		_, _ = io.WriteString(w, "hello-chain")
	}))
}

// TestRelayChainHTTPProxyCarriesTunnel: websocket rides a CONNECT chain. The
// proof the chain was actually used is the proxy's recorded hop — the
// relay node dials NOTHING around it.
func TestRelayChainHTTPProxyCarriesTunnel(t *testing.T) {
	upstream := newChainUpstream(t)
	upPort := portOf(t, upstream.Listener.Addr().String())
	backend := tunnelTestServer(t, upstream)

	proxyURL, hops := newCONNECTChainProxy(t)
	clearChainEnv(t)
	t.Setenv("https_proxy", proxyURL)

	front := newTLSFront(t, backend, false)
	httpAddr, stop := wireRelayNode(t, front.URL+tunnelPath)
	defer stop()

	chainFetch(t, httpAddr, testTargetAlias, upPort)

	recorded := hops()
	tunnelAddr := front.Listener.Addr().String()
	// Two dials, deliberately: the disposable ALPN probe (a wss leg has TLS
	// to inspect) and the session itself. Both ride the chain — routing is
	// one leg, not a per-transport choice (docs/d094).
	if len(recorded) != 2 {
		t.Fatalf("chain hops=%d, want exactly 2 (ALPN probe + session); hops=%+v", len(recorded), recorded)
	}
	if recorded[0].target != tunnelAddr {
		t.Fatalf("chain hop target=%q, want the tunnel endpoint %q", recorded[0].target, tunnelAddr)
	}
	for _, h := range recorded {
		if h.header.Get("Authorization") != "" || h.header.Get("Proxy-Authorization") != "" {
			t.Fatalf("credential visible to the chain proxy: %v", h.header)
		}
	}

	// /healthz reports the chain beside the tunnel endpoint (host only).
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://"+httpAddr+healthPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var status map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&status); err != nil {
		t.Fatal(err)
	}
	if got, _ := status["chain"].(string); !strings.HasPrefix(got, "http://") || !strings.Contains(got, proxyHostOf(t, proxyURL)) {
		t.Fatalf("health chain=%v, want the proxy host", status["chain"])
	}
}

// TestALPNProbeRidesHTTPChain: h2-post-unbounded's leg — the disposable ALPN probe —
// also dials through the chain, TLS end-to-end above it.
func TestALPNProbeRidesHTTPChain(t *testing.T) {
	backend := newHTTPServer(t, http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {}))
	front := newTLSFront(t, backend, true)

	proxyURL, hops := newCONNECTChainProxy(t)
	chain, err := parseChainProxy(proxyURL)
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(front.URL)
	if err != nil {
		t.Fatal(err)
	}
	u.Scheme = "wss"
	dialCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	proto, err := alpnNegotiate(dialCtx, u, []string{"h2", "http/1.1"}, chain.dial, false)
	if err != nil {
		t.Fatalf("alpnNegotiate over chain: %v", err)
	}
	if proto != "h2" {
		t.Fatalf("proto=%q, want h2 through the chain", proto)
	}
	recorded := hops()
	if len(recorded) != 1 || recorded[0].target != front.Listener.Addr().String() {
		t.Fatalf("chain hops=%+v, want one hop to %s", recorded, front.Listener.Addr())
	}
}

// TestALPNMemorySkipsTheProbeWithinItsWindow: what one probe learned is
// remembered (d270), so a second dial inside alpnMemory pays the carrier's own
// connection and nothing else — and the probe runs again once the window has
// passed, which is what keeps an edge change discoverable without a restart.
func TestALPNMemorySkipsTheProbeWithinItsWindow(t *testing.T) {
	backend := newHTTPServer(t, http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {}))
	front := newTLSFront(t, backend, true)

	proxyURL, hops := newCONNECTChainProxy(t)
	chain, err := parseChainProxy(proxyURL)
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(front.URL)
	if err != nil {
		t.Fatal(err)
	}
	u.Scheme = "wss"
	// The hop counter is the observation point: the probe is the only
	// connection this call makes, so each probe is exactly one chain CONNECT.
	node := newRelayNode(relayConfig{tunnelURL: u, chain: chain})
	dialCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	proto, err := node.negotiatedALPN(dialCtx)
	if err != nil {
		t.Fatalf("first probe: %v", err)
	}
	if proto != "h2" {
		t.Fatalf("proto=%q, want h2", proto)
	}
	if n := len(hops()); n != 1 {
		t.Fatalf("hops after the first dial = %d, want 1 (the probe)", n)
	}

	if _, err := node.negotiatedALPN(dialCtx); err != nil {
		t.Fatalf("remembered answer: %v", err)
	}
	if n := len(hops()); n != 1 {
		t.Fatalf("hops after a dial inside the window = %d, want 1 (no second probe)", n)
	}

	node.alpnGoodUntil = time.Now().Add(-time.Second)
	if _, err := node.negotiatedALPN(dialCtx); err != nil {
		t.Fatalf("probe after expiry: %v", err)
	}
	if n := len(hops()); n != 2 {
		t.Fatalf("hops after the window expired = %d, want 2 (probed again)", n)
	}
}

// TestSOCKS5ChainCredentials pins the RFC 1929 client path against a
// requiring proxy, and the fail-closed refusal when none are configured.
func TestSOCKS5ChainCredentials(t *testing.T) {
	upstream := newChainUpstream(t)
	target := upstream.Listener.Addr().String()
	proxyAddr, _ := newSOCKS5ChainProxy(t, true)

	withCreds, err := parseChainProxy("socks5://u1:rusty@" + proxyAddr)
	if err != nil {
		t.Fatal(err)
	}
	dialCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := withCreds.dial(dialCtx, "tcp", target)
	if err != nil {
		t.Fatalf("socks5 chain with credentials: %v", err)
	}
	defer conn.Close()
	mustWrite(t, conn, "GET /chain HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if string(body) != "hello-chain" {
		t.Fatalf("body=%q, want hello-chain", body)
	}

	withoutCreds, err := parseChainProxy("socks5://" + proxyAddr)
	if err != nil {
		t.Fatal(err)
	}
	// The proxy refuses the no-auth offer outright (0xFF); the client must
	// fail closed rather than downgrade — the proxy's choice is its own.
	if _, err := withoutCreds.dial(dialCtx, "tcp", target); err == nil || !strings.Contains(err.Error(), "no acceptable auth method") {
		t.Fatalf("err=%v, want the auth-method refusal", err)
	}
}

// proxyHostOf extracts host:port from a proxy URL for log/health asserts.
func proxyHostOf(t *testing.T, raw string) string {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u.Host
}

// socks5FixtureHandshake is the proxy half of RFC 1928/1929, split out of
// the accept loop so the conn's ownership stays unambiguous: false means
// the caller closes it, true hands the upstream conn to pipe goroutines
// that own BOTH conns' lifetime (a defer-close in the handshake goroutine
// would kill every tunnel the instant the handshake returned).
// The RFC 1929 frame is [VER ULEN UNAME PLEN PASSWD] — VER first.
func socks5FixtureHandshake(conn net.Conn, requireAuth bool, record func(string)) (net.Conn, bool) {
	var head [2]byte
	if _, err := io.ReadFull(conn, head[:]); err != nil || head[0] != socksVersion {
		return nil, false
	}
	methods := make([]byte, int(head[1]))
	if _, err := io.ReadFull(conn, methods); err != nil {
		return nil, false
	}
	method := byte(socksNoAuth)
	if requireAuth {
		method = 2
	}
	if !containsByte(methods, method) {
		_, _ = conn.Write([]byte{socksVersion, 0xff})
		return nil, false
	}
	if _, err := conn.Write([]byte{socksVersion, method}); err != nil {
		return nil, false
	}
	if method == 2 {
		var ver [1]byte
		if _, err := io.ReadFull(conn, ver[:]); err != nil {
			return nil, false
		}
		var ul [1]byte
		if _, err := io.ReadFull(conn, ul[:]); err != nil {
			return nil, false
		}
		if _, err := io.ReadFull(conn, make([]byte, int(ul[0]))); err != nil {
			return nil, false
		}
		var pl [1]byte
		if _, err := io.ReadFull(conn, pl[:]); err != nil {
			return nil, false
		}
		if _, err := io.ReadFull(conn, make([]byte, int(pl[0]))); err != nil {
			return nil, false
		}
		if _, err := conn.Write([]byte{1, 0}); err != nil {
			return nil, false
		}
	}
	var req [4]byte
	if _, err := io.ReadFull(conn, req[:]); err != nil || req[1] != 1 {
		return nil, false
	}
	var host string
	switch req[3] {
	case 1:
		var b [4]byte
		if _, err := io.ReadFull(conn, b[:]); err != nil {
			return nil, false
		}
		host = net.IP(b[:]).String()
	case 4:
		var b [16]byte
		if _, err := io.ReadFull(conn, b[:]); err != nil {
			return nil, false
		}
		host = net.IP(b[:]).String()
	case 3:
		var l [1]byte
		if _, err := io.ReadFull(conn, l[:]); err != nil {
			return nil, false
		}
		name := make([]byte, int(l[0]))
		if _, err := io.ReadFull(conn, name); err != nil {
			return nil, false
		}
		host = string(name)
	default:
		return nil, false
	}
	var pb [2]byte
	if _, err := io.ReadFull(conn, pb[:]); err != nil {
		return nil, false
	}
	target := net.JoinHostPort(host, strconv.Itoa(int(pb[0])<<8|int(pb[1])))
	record(target)
	up, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(context.Background(), "tcp", target)
	if err != nil {
		_, _ = conn.Write([]byte{socksVersion, 0x05, 0, 1, 0, 0, 0, 0, 0, 0})
		return nil, false
	}
	if _, err := conn.Write([]byte{socksVersion, 0, 0, 1, 0, 0, 0, 0, 0, 0}); err != nil {
		up.Close()
		return nil, false
	}
	return up, true
}

// TestRelayChainSOCKS5ProxyCarriesTunnel: the SOCKS5 chain carries a real
// tunnel, not only a dial. The websocket rung rides it here (an h1.1 TLS
// front, so the ALPN probe reports "h2 not offered" and the session dials as
// an upgrade), which is the shape every carrier's tunnelDial shares
// (docs/d094).
func TestRelayChainSOCKS5ProxyCarriesTunnel(t *testing.T) {
	upstream := newChainUpstream(t)
	upPort := portOf(t, upstream.Listener.Addr().String())
	backend := tunnelTestServer(t, upstream)

	socksAddr, targets := newSOCKS5ChainProxy(t, false)
	clearChainEnv(t)
	t.Setenv("SOCKS_SERVER", socksAddr)

	front := newTLSFront(t, backend, false)
	httpAddr, stop := wireRelayNode(t, front.URL+tunnelPath)
	defer stop()
	logBuf := captureLog(t)

	chainFetch(t, httpAddr, testTargetAlias, upPort)

	waitForLog(t, logBuf, "transport=websocket")
	tunnelAddr := front.Listener.Addr().String()
	if recorded := targets(); len(recorded) == 0 || recorded[0] != tunnelAddr {
		t.Fatalf("socks chain targets=%v, want the tunnel endpoint %q", recorded, tunnelAddr)
	}
}
