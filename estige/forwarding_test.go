package main

// forwarding_test.go — docs/d144's argv grammar and one end-to-end forward.

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestParseForwardArg(t *testing.T) {
	cases := []struct {
		arg     string
		want    forwardSpec
		wantErr string
	}{
		{arg: "2222:git.example.com:22", want: forwardSpec{bind: "127.0.0.1", port: 2222, host: "git.example.com", dest: 22}},
		{arg: "127.0.0.2:5432:db.example:5432", want: forwardSpec{bind: "127.0.0.2", port: 5432, host: "db.example", dest: 5432}},
		{arg: "::1:9000:svc:80", wantErr: "port"},
		{arg: "8080:host", wantErr: "want"},
		{arg: "8080::80", wantErr: "empty"},
		{arg: "0:host:80", wantErr: "port"},
		{arg: "8080:host:70000", wantErr: "port"},
		{arg: "0.0.0.0:8080:host:80", wantErr: "loopback"},
		{arg: "8080:host:80:extra", wantErr: "port"},
	}
	for _, tc := range cases {
		got, err := parseForwardArg(tc.arg)
		if tc.wantErr != "" {
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Errorf("parseForwardArg(%q) err=%v, want containing %q", tc.arg, err, tc.wantErr)
			}
			continue
		}
		if err != nil {
			t.Errorf("parseForwardArg(%q): %v", tc.arg, err)
			continue
		}
		if got != tc.want {
			t.Errorf("parseForwardArg(%q) = %+v, want %+v", tc.arg, got, tc.want)
		}
	}
}

func TestParseForwardsRejectsDuplicatesAndTheCap(t *testing.T) {
	if _, err := parseForwards([]string{"9000:a:1", "127.0.0.1:9000:b:2"}); err == nil ||
		!strings.Contains(err.Error(), "already bound") {
		t.Fatalf("duplicate listener: err=%v", err)
	}
	args := make([]string, 0, maxForwards+1)
	for i := range maxForwards + 1 {
		args = append(args, fmt.Sprintf("%d:host:%d", 9000+i, i+1))
	}
	if _, err := parseForwards(args); err == nil || !strings.Contains(err.Error(), "cap") {
		t.Fatalf("cap: err=%v", err)
	}
}

// TestLocalForwardEndToEnd: one -L listener, one ordinary CONNECT per
// accepted connection, the exit's egress table unchanged.
func TestLocalForwardEndToEnd(t *testing.T) {
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("hello-forward"))
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())

	s := newTunnelServer(t, true, egressConfig{
		AdditionalAllowedCidrs: []string{"127.0.0.0/8"},
		Ports:                  []uint16{upPort},
	})
	exit := newHTTPSServer(t, s)

	writeTestRelayJSON(t, "wss://"+exit.Listener.Addr().String()+tunnelPath)
	t.Setenv(envClientLabel, "forward-e2e")
	httpAddr := freeLoopbackAddr(t)
	socksAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(httpAddr, socksAddr, "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	_, portText, err := net.SplitHostPort(freeLoopbackAddr(t))
	if err != nil {
		t.Fatal(err)
	}
	listenPort, err := strconv.ParseUint(portText, 10, 16)
	if err != nil {
		t.Fatal(err)
	}
	cfg.forwards = []forwardSpec{{bind: "127.0.0.1", port: uint16(listenPort), host: testTargetAlias, dest: upPort}}

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runRelayNode(runCtx, cfg) }()
	waitForHealth(t, "http://"+httpAddr+healthPath)
	logBuf := captureLog(t)

	conn, err := new(net.Dialer).DialContext(context.Background(), "tcp", net.JoinHostPort("127.0.0.1", strconv.FormatUint(listenPort, 10)))
	if err != nil {
		t.Fatalf("forward listener: %v", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := conn.Write([]byte("GET /fwd HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("forward response: %v", err)
	}
	defer resp.Body.Close()
	body := make([]byte, len("hello-forward"))
	if _, err := resp.Body.Read(body); err != nil && err.Error() != "EOF" {
		t.Fatal(err)
	}
	if string(body) != "hello-forward" {
		t.Fatalf("body=%q", body)
	}
	waitForLog(t, logBuf, "via=forward")
	assertNoAdmissionMaterial(t, logBuf.String())
	if strings.Contains(logBuf.String(), encodeCert(testV5CertDER)) {
		t.Fatalf("credential leaked through the forward path:\n%s", logBuf.String())
	}

	// Close the forwarded connection before draining: a live session makes
	// the drain wait out its grace, which is the intended production
	// behaviour but not what this test is measuring.
	_ = conn.Close()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("relay shutdown: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("relay did not stop")
	}
}

// A failed bind must close the listeners opened before it (d144): a port
// left bound makes the operator's retry fail against the *new* bind, hiding
// the one that actually refused.
func TestBindForwardsRollbackReleasesTheBoundPorts(t *testing.T) {
	held, err := new(net.ListenConfig).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	badPort := portOf(t, held.Addr().String())

	goodSpec := forwardSpec{bind: "127.0.0.1", port: freePort(t), host: testTargetAlias, dest: 443}
	badSpec := forwardSpec{bind: "127.0.0.1", port: badPort, host: testTargetAlias, dest: 443}

	c := &relayNode{}
	_, err = c.bindForwards(context.Background(), []forwardSpec{goodSpec, badSpec})
	if err == nil {
		t.Fatal("bindForwards accepted a spec whose port is already held")
	}
	if !strings.Contains(err.Error(), fmt.Sprintf("forward 127.0.0.1:%d", badPort)) {
		t.Fatalf("the error hides the bind that refused: %v", err)
	}
	// The first spec's listener must be gone with the call: re-binding it is
	// the observable the rollback exists for.
	ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", fmt.Sprintf("127.0.0.1:%d", goodSpec.port))
	if err != nil {
		t.Fatalf("the rolled-back port is still bound: %v", err)
	}
	ln.Close()
}

// Every listener the relay binds must be unbound when it stops — the drain
// arm and the serve-error arm share one close for exactly this contract. The
// serve-error arm itself cannot be driven from outside the process (Serve
// only returns when its own listener closes, and no test holds that handle);
// what this pins is the shared close both arms call.
func TestRelayStopsWithEveryListenerUnbound(t *testing.T) {
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("release-ok"))
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())
	s := newTunnelServer(t, true, egressConfig{AdditionalAllowedCidrs: []string{"127.0.0.0/8"}, Ports: []uint16{upPort}})
	exit := newHTTPSServer(t, s)
	writeTestRelayJSON(t, "wss://"+exit.Listener.Addr().String()+tunnelPath)
	t.Setenv(envClientLabel, "release")
	httpAddr := freeLoopbackAddr(t)
	socksAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(httpAddr, socksAddr, "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	fwdPort := freePort(t)
	cfg.forwards = []forwardSpec{{bind: "127.0.0.1", port: fwdPort, host: testTargetAlias, dest: upPort}}

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runRelayNode(runCtx, cfg) }()
	waitForHealth(t, "http://"+httpAddr+healthPath)

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("relay shutdown: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("relay did not stop")
	}
	for name, addr := range map[string]string{
		"forward": fmt.Sprintf("127.0.0.1:%d", fwdPort),
		"socks":   socksAddr,
	} {
		ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", addr)
		if err != nil {
			t.Fatalf("the %s listener survived the relay: %v", name, err)
		}
		ln.Close()
	}
}

// freePort picks an unused loopback port the same way the e2e fixtures do,
// The serve-error arm (b7d7198): Serve dying on its own must leave every
// auxiliary listener unbound and read as a clean stop when the listener was
// closed. Closing Serve's own listener is the only way it returns while the
// context is live, which is exactly why cfg.proxyListen exists: the test
// holds the handle production never has.
func TestServeErrReleasesEveryListener(t *testing.T) {
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("serveerr-ok"))
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())
	s := newTunnelServer(t, true, egressConfig{AdditionalAllowedCidrs: []string{"127.0.0.0/8"}, Ports: []uint16{upPort}})
	exit := newHTTPSServer(t, s)
	writeTestRelayJSON(t, "wss://"+exit.Listener.Addr().String()+tunnelPath)
	t.Setenv(envClientLabel, "serveerr")
	proxyLn, err := new(net.ListenConfig).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	socksAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(proxyLn.Addr().String(), socksAddr, "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	cfg.proxyListen = proxyLn
	fwdPort := freePort(t)
	cfg.forwards = []forwardSpec{{bind: "127.0.0.1", port: fwdPort, host: testTargetAlias, dest: upPort}}

	runCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runRelayNode(runCtx, cfg) }()
	waitForHealth(t, "http://"+proxyLn.Addr().String()+healthPath)

	// Kill Serve where it lives: the context stays live, so the select's
	// serve-error arm is the arm that answers.
	_ = proxyLn.Close()
	select {
	case err := <-done:
		// A closed listener is the drain shape's own error, read as a clean
		// stop — but only AFTER the arm closed the ports it owned.
		if err != nil {
			t.Fatalf("runRelayNode on a closed listener: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("relay did not stop when Serve died")
	}
	for name, addr := range map[string]string{
		"forward": fmt.Sprintf("127.0.0.1:%d", fwdPort),
		"socks":   socksAddr,
	} {
		ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", addr)
		if err != nil {
			t.Fatalf("the %s listener survived the serve error: %v", name, err)
		}
		ln.Close()
	}
}

// The drain's Shutdown deadline is the one signal an unfinished drain sends
// (b7d7198): a connection still reading its headers past the grace means
// httpSrv.Shutdown timed out, and nothing but this warn reports it. The
// grace is shrunk through the drainGrace seam; the half-open connection is
// what holds Shutdown past it.
func TestDrainReportsAnUnfinishedShutdown(t *testing.T) {
	oldGrace := drainGrace
	drainGrace = 100 * time.Millisecond
	t.Cleanup(func() { drainGrace = oldGrace })

	s := newTunnelServer(t, true, egressConfig{AdditionalAllowedCidrs: []string{"127.0.0.0/8"}})
	exit := newHTTPSServer(t, s)
	writeTestRelayJSON(t, "wss://"+exit.Listener.Addr().String()+tunnelPath)
	t.Setenv(envClientLabel, "drain-warn")
	httpAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(httpAddr, freeLoopbackAddr(t), "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	logBuf := captureLog(t)
	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runRelayNode(runCtx, cfg) }()
	waitForHealth(t, "http://"+httpAddr+healthPath)

	// A header that never finishes: the server holds this connection in
	// StateActive, and Shutdown must wait out its whole deadline on it.
	stalled := rawDial(t, httpAddr)
	defer stalled.Close()
	mustWrite(t, stalled, "GET / HTTP/1.1\r\nHost: local.test\r\n")

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("runRelayNode: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("relay did not stop on cancel")
	}
	// The warn arrives from the shutdown goroutine, racing the return: the
	// log is the wait, and it must name the deadline that expired.
	waitForLog(t, logBuf, "[vpn-relay] drain:")
	if !strings.Contains(logBuf.String(), "context deadline exceeded") {
		t.Fatalf("the drain warn does not name the expired grace:\n%s", logBuf.String())
	}
}

// as a uint16 for forwardSpec.
func freePort(t *testing.T) uint16 {
	t.Helper()
	ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return portOf(t, ln.Addr().String())
}
