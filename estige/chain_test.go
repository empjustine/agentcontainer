package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Unauthenticated probes of the chain wrapper write an access record too;
// it must carry this process's role, not hardcode the exit's (d304/d155).
func TestChain404AccessRecordRole(t *testing.T) {
	prev := nodeRole
	nodeRole = roleRelay
	t.Cleanup(func() { nodeRole = prev })
	buf := captureLog(t)
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:3128"+healthPath, nil)
	writeFunnel404(httptest.NewRecorder(), req)
	if !strings.Contains(buf.String(), "role=relay event=request status=404") {
		t.Fatalf("relay 404 access record had the wrong role: %s", buf.String())
	}
}

func TestChainCredential(t *testing.T) {
	c, err := newChainCredential()
	if err != nil {
		t.Fatal(err)
	}
	other, err := newChainCredential()
	if err != nil {
		t.Fatal(err)
	}
	if c.user == "" || c.pass == "" || c == other {
		t.Fatal("credential is empty or repeated")
	}
	if !c.matches(c.user, c.pass) {
		t.Fatal("own credential refused")
	}
	if c.matches(c.user, other.pass) || c.matches(other.user, c.pass) || c.matches("", "") {
		t.Fatal("a wrong or empty credential accepted")
	}
	good := "Basic " + base64.StdEncoding.EncodeToString([]byte(c.user+":"+c.pass))
	if !c.basicOK(good) {
		t.Fatal("valid Basic credential refused")
	}
	for _, bad := range []string{
		"",
		"Bearer " + c.user,
		"Basic not-base64!!!",
		"Basic " + base64.StdEncoding.EncodeToString([]byte(other.user+":"+other.pass)),
		"Basic " + base64.StdEncoding.EncodeToString([]byte(c.user)),
	} {
		if c.basicOK(bad) {
			t.Fatalf("invalid Basic credential accepted: %q", bad)
		}
	}
	var nilCred *chainCredential
	if nilCred.basicOK(good) {
		t.Fatal("nil credential accepted anything")
	}
}

func TestChainChildEnv(t *testing.T) {
	cred, err := newChainCredential()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(envHTTPProxy, "http://corporate-proxy:8080")
	t.Setenv("ALL_PROXY", "socks5://corporate-proxy:1080")
	env := chainChildEnv("127.0.0.1:3128", "127.0.0.1:1080", cred)
	joined := strings.Join(env, "\n")
	if strings.Contains(joined, "corporate-proxy") {
		t.Fatal("inherited proxy env survived into the child")
	}
	wantHTTP := "http://" + cred.user + ":" + cred.pass + "@127.0.0.1:3128"
	wantSOCKS := "socks5h://" + cred.user + ":" + cred.pass + "@127.0.0.1:1080"
	for _, want := range []string{envHTTPProxy, "http_proxy", envHTTPSProxy, "https_proxy"} {
		if !strings.Contains(joined, want+"="+wantHTTP) {
			t.Fatalf("%s missing credentialed loopback URL", want)
		}
	}
	for _, want := range []string{"ALL_PROXY", "all_proxy"} {
		if !strings.Contains(joined, want+"="+wantSOCKS) {
			t.Fatalf("%s missing credentialed socks5h URL", want)
		}
	}
	if strings.Contains(joined, "NODE_USE_ENV_PROXY=1") == false {
		t.Fatal("NODE_USE_ENV_PROXY missing")
	}
}

// wireCredentialedRelay starts the relay role in single-use wrapper posture on
// two ephemeral loopback listeners and returns both addresses plus a stop func.
func wireCredentialedRelay(t *testing.T, tunnelURL string, cred chainCredential) (string, string, func()) {
	t.Helper()
	writeTestRelayJSON(t, tunnelURL)
	cfg, err := relayConfigFromEnv("127.0.0.1:0", "127.0.0.1:0", "", false, false)
	if err != nil {
		t.Fatalf("relayConfigFromEnv: %v", err)
	}
	cfg.credential = &cred
	lc := new(net.ListenConfig)
	httpLn, err := lc.Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	socksLn, err := lc.Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		_ = httpLn.Close()
		t.Fatal(err)
	}
	cfg.proxyListen, cfg.socksListen = httpLn, socksLn
	runCtx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- runRelayNode(runCtx, cfg) }()
	return httpLn.Addr().String(), socksLn.Addr().String(), func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("runRelayNode: %v", err)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("credentialed relay did not stop")
		}
	}
}

func TestChainCredentialedDoors(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "through-the-tunnel")
	}))
	defer upstream.Close()
	targetURL := mustTunnelURL(t, newHTTPSServer(t, tunnelTestBackend(t, upstream))).String()
	cred, err := newChainCredential()
	if err != nil {
		t.Fatal(err)
	}
	httpAddr, socksAddr, stop := wireCredentialedRelay(t, targetURL, cred)
	defer stop()

	basic := "Basic " + base64.StdEncoding.EncodeToString([]byte(cred.user+":"+cred.pass))
	direct := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 5 * time.Second}
	unauth := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(&url.URL{Scheme: "http", Host: httpAddr})},
		Timeout:   5 * time.Second,
	}
	authed := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(&url.URL{
			Scheme: "http", Host: httpAddr, User: url.UserPassword(cred.user, cred.pass),
		})},
		Timeout: 5 * time.Second,
	}

	// Every unauthenticated door — health, CONNECT, absolute-form forward —
	// answers the identical camouflage 404.
	for _, tc := range []struct {
		name string
		run  func() (*http.Response, error)
	}{
		{"health", func() (*http.Response, error) { return getURL(direct, "http://"+httpAddr+healthPath) }},
		{"connect", func() (*http.Response, error) {
			return unauth.Do(&http.Request{
				Method: http.MethodConnect, URL: &url.URL{Scheme: "http", Host: upstream.Listener.Addr().String()},
				Header: make(http.Header), Host: upstream.Listener.Addr().String(),
			})
		}},
		{"forward", func() (*http.Response, error) {
			return getURL(unauth, "http://"+strings.TrimPrefix(upstream.URL, "http://")+"/probe")
		}},
	} {
		t.Run("404/"+tc.name, func(t *testing.T) {
			resp, err := tc.run()
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != http.StatusNotFound || string(body) != "404 page not found\n" {
				t.Fatalf("got %d %q, want the camouflage 404", resp.StatusCode, body)
			}
		})
	}

	// The evaluation's own credential reaches both health and the tunnel.
	healthReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "http://"+httpAddr+healthPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	healthReq.Header.Set("Proxy-Authorization", basic)
	resp, err := direct.Do(healthReq)
	if err != nil {
		t.Fatal(err)
	}
	var health map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || health["status"] != "ok" {
		t.Fatalf("authenticated health: %d %v", resp.StatusCode, health)
	}
	// Verify the gate accepts the exact Basic form the helper built.
	if !mustChainCred(t, cred).basicOK(basic) {
		t.Fatal("the Basic header built for the test did not match")
	}

	aliasURL := "http://" + net.JoinHostPort(testTargetAlias, strconv.Itoa(int(portOf(t, upstream.Listener.Addr().String())))) + "/authed"
	resp, err = getURL(authed, aliasURL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "through-the-tunnel" {
		t.Fatalf("authenticated forward: %d %q", resp.StatusCode, body)
	}
	// SOCKS5: no-auth is refused, wrong RFC 1929 creds fail, the right tuple
	// tunnels to the upstream.
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(context.Background(), "tcp", socksAddr)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = conn.Write([]byte{5, 1, 0})
	var sel [2]byte
	if _, err := io.ReadFull(conn, sel[:]); err != nil || sel[1] != 0xff {
		t.Fatalf("no-auth SOCKS greeting = %v, %v; want 0xff", sel, err)
	}
	conn.Close()

	socksTarget := net.JoinHostPort(testTargetAlias, strconv.Itoa(int(portOf(t, upstream.Listener.Addr().String()))))
	if !socksAuthCheck(t, socksAddr, cred.user, "wrong-pass", socksTarget, false) {
		t.Fatal("wrong SOCKS5 credential was accepted")
	}
	if !socksAuthCheck(t, socksAddr, cred.user, cred.pass, socksTarget, true) {
		t.Fatal("correct SOCKS5 credential was refused")
	}
}

func mustChainCred(t *testing.T, c chainCredential) *chainCredential {
	t.Helper()
	return &c
}

// socksAuthCheck completes the RFC 1929 greeting and, on success, a CONNECT to
// the upstream through the tunnel to confirm the credential opened a session.
func socksAuthCheck(t *testing.T, addr, user, pass, target string, wantOK bool) bool {
	t.Helper()
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(context.Background(), "tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = conn.Write([]byte{5, 1, 2})
	var sel [2]byte
	if _, err := io.ReadFull(conn, sel[:]); err != nil || sel[1] != 2 {
		t.Fatalf("SOCKS method selection = %v, %v; want auth method 2", sel, err)
	}
	auth := append([]byte{1, byte(len(user))}, user...)
	auth = append(auth, byte(len(pass)))
	auth = append(auth, pass...)
	if _, err := conn.Write(auth); err != nil {
		t.Fatal(err)
	}
	var arep [2]byte
	if _, err := io.ReadFull(conn, arep[:]); err != nil {
		t.Fatal(err)
	}
	if !wantOK {
		return arep[1] == 1
	}
	if arep[1] != 0 {
		return false
	}
	// A domain-name CONNECT through the credentialed door.
	host, portStr, err := net.SplitHostPort(target)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.ParseUint(portStr, 10, 16)
	if err != nil {
		t.Fatal(err)
	}
	req := make([]byte, 0, 5+len(host)+2)
	req = append(req, 5, 1, 0, 3, byte(len(host)))
	req = append(req, host...)
	req = append(req, byte(port>>8), byte(port))
	if _, err := conn.Write(req); err != nil {
		t.Fatal(err)
	}
	var head [2]byte
	if _, err := io.ReadFull(conn, head[:]); err != nil {
		t.Fatal(err)
	}
	if head[0] != 5 || head[1] != 0 {
		return false
	}
	var bnd [1 + 4 + 2]byte
	_, err = io.ReadFull(conn, bnd[:])
	return err == nil
}

func getURL(client *http.Client, rawURL string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, err
	}
	return client.Do(req)
}
