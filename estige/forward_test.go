// forward_test.go — close signalling for the cleartext forward branch
// (docs/d103): the HTTP exchange adapter must speak the same CLOSE/ABORT
// vocabulary as relay() so the exit never holds a finished target (d271).
package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"
)

// wireForwardFixture starts the production exit behind an h2 edge and a relay
// node whose loopback proxy carries cleartext forward requests. forwards are
// optional -L listeners for the raw TCP close tests beside this file.
func wireForwardFixture(t *testing.T, upPort uint16, forwards []forwardSpec) (string, *syncBuffer) {
	t.Helper()
	s := newTunnelServer(t, true, egressConfig{
		AdditionalAllowedCidrs: []string{"127.0.0.0/8"},
		Ports:                  []uint16{upPort},
	})
	front := newTLSFront(t, newHTTPServer(t, s), true)
	writeTestRelayJSON(t, front.URL+tunnelPath)
	t.Setenv(envClientLabel, "forward-close")
	httpAddr := freeLoopbackAddr(t)
	socksAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(httpAddr, socksAddr, "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	cfg.forwards = forwards
	logBuf := captureLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- runRelayNode(ctx, cfg) }()
	waitForHealth(t, "http://"+httpAddr+healthPath)
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil {
				t.Errorf("runRelayNode: %v", err)
			}
		case <-time.After(10 * time.Second):
			t.Errorf("relay node did not stop")
		}
	})
	return httpAddr, logBuf
}

func forwardTargetForTest(upPort uint16) string {
	return net.JoinHostPort(testTargetAlias, strconv.Itoa(int(upPort)))
}

func TestCleartextForwardCleanCloseSendsCloseFrame(t *testing.T) {
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "forward-clean")
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())
	httpAddr, logBuf := wireForwardFixture(t, upPort, nil)

	conn := rawDial(t, httpAddr)
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	target := forwardTargetForTest(upPort)
	mustWrite(t, conn, "GET http://"+target+"/clean HTTP/1.1\r\nHost: "+target+"\r\nConnection: close\r\n\r\n")
	resp := readHTTPResponse(t, bufio.NewReader(conn))
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(body) != "forward-clean" {
		t.Fatalf("body = %q", body)
	}
	_ = conn.Close()

	waitForLog(t, logBuf, "role=exit event=close")
	waitForLog(t, logBuf, "role=relay event=close")
	dumped := logBuf.String()
	if strings.Contains(dumped, "carrier lost") {
		t.Fatalf("a clean forward close looked like a carrier break:\n%s", dumped)
	}
	if !strings.Contains(dumped, "outcome=closed") {
		t.Fatalf("a clean forward close was not recorded as clean:\n%s", dumped)
	}
}

func TestCleartextForwardClientAbortResetsTarget(t *testing.T) {
	ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	upPort := portOf(t, ln.Addr().String())
	targetEnded := make(chan error, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		br := bufio.NewReader(conn)
		if _, err := http.ReadRequest(br); err != nil {
			targetEnded <- err
			return
		}
		if _, err := io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 100000000\r\n\r\n"); err != nil {
			targetEnded <- err
			return
		}
		chunk := bytes.Repeat([]byte("x"), 4096)
		for {
			if _, err := conn.Write(chunk); err != nil {
				targetEnded <- err
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()
	httpAddr, logBuf := wireForwardFixture(t, upPort, nil)

	conn := rawDial(t, httpAddr)
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	target := forwardTargetForTest(upPort)
	mustWrite(t, conn, "GET http://"+target+"/abort HTTP/1.1\r\nHost: "+target+"\r\nConnection: close\r\n\r\n")
	br := bufio.NewReader(conn)
	status, err := br.ReadString('\n')
	if err != nil || !strings.Contains(status, " 200 ") {
		t.Fatalf("forward status=%q err=%v", status, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("reading response headers: %v", err)
		}
		if line == "\r\n" {
			break
		}
	}
	prefix := make([]byte, 1024)
	if _, err := io.ReadFull(br, prefix); err != nil {
		t.Fatalf("reading response prefix: %v", err)
	}
	// RST the relay's viewed client connection: aborting an in-flight response
	// must reach the exit as ABORT and reset the target, never as a clean end.
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		t.Fatalf("client conn is %T, want *net.TCPConn", conn)
	}
	if err := tcp.SetLinger(0); err != nil {
		t.Fatalf("set linger 0: %v", err)
	}
	if err := conn.Close(); err != nil {
		t.Fatalf("close client: %v", err)
	}

	select {
	case err := <-targetEnded:
		if err == nil || errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
			t.Fatalf("target end = %v, want an aborted connection error", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("exit did not reset the target after the client aborted; logs so far:\n%s", logBuf.String())
	}
	waitForLog(t, logBuf, "role=exit event=close")
	dumped := logBuf.String()
	if !strings.Contains(dumped, "outcome=peer-abort") ||
		!strings.Contains(dumped, "abort=local-error") {
		t.Fatalf("the exit did not record the relay's abort:\n%s", dumped)
	}
	if strings.Contains(dumped, "carrier lost") {
		t.Fatalf("the abort was mistaken for a carrier break:\n%s", dumped)
	}
}

// The other direction on the same door: the exit's target resets mid-response,
// so the exit sends ABORT and the relay's parsed exchange must record the
// reason it received. Before the reason byte reached the adapter, this line
// could only say outcome=peer-abort (d271's "the receiver logs the reason").
func TestCleartextForwardPeerAbortCarriesItsReason(t *testing.T) {
	originReset := make(chan struct{}, 1)
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "partial")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			t.Error("the test origin is not a hijacker")
			return
		}
		conn, _, err := hj.Hijack()
		if err != nil {
			t.Errorf("hijack: %v", err)
			return
		}
		// Linger 0 turns the origin's close into a reset, which the exit reads
		// as a broken target rather than a finished response.
		if tcp, ok := conn.(*net.TCPConn); ok {
			_ = tcp.SetLinger(0)
		}
		_ = conn.Close()
		originReset <- struct{}{}
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())
	httpAddr, logBuf := wireForwardFixture(t, upPort, nil)

	conn := rawDial(t, httpAddr)
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	target := forwardTargetForTest(upPort)
	mustWrite(t, conn, "GET http://"+target+"/reset HTTP/1.1\r\nHost: "+target+"\r\n\r\n")
	select {
	case <-originReset:
	case <-time.After(10 * time.Second):
		t.Fatal("the origin handler never ran")
	}

	waitForLog(t, logBuf, "role=relay event=close")
	waitForLog(t, logBuf, "role=exit event=close")
	dumped := logBuf.String()
	var relayLine, exitLine string
	for line := range strings.SplitSeq(dumped, "\n") {
		switch {
		case strings.Contains(line, "role=relay event=close"):
			relayLine = line
		case strings.Contains(line, "role=exit event=close"):
			exitLine = line
		}
	}
	if !strings.Contains(relayLine, "outcome=peer-abort abort=local-error") {
		t.Fatalf("the relay did not record the reason it received:\n%s", dumped)
	}
	// The sender names its own outcome and has received no reason to report.
	if !strings.Contains(exitLine, "outcome=local-error") || strings.Contains(exitLine, "abort=") {
		t.Fatalf("the exit's record claims a reason it did not receive:\n%s", dumped)
	}
}

func TestCleartextForwardUpgradeCloseSendsCloseFrame(t *testing.T) {
	upstream := newHTTPServer(t, http.HandlerFunc(upgradeEchoHandler))
	upPort := portOf(t, upstream.Listener.Addr().String())
	httpAddr, logBuf := wireForwardFixture(t, upPort, nil)

	conn := rawDial(t, httpAddr)
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	target := forwardTargetForTest(upPort)
	mustWrite(t, conn, "GET ws://"+target+"/echo HTTP/1.1\r\n"+
		"Host: "+target+"\r\n"+
		"Connection: Upgrade\r\nUpgrade: websocket\r\n"+
		"Sec-WebSocket-Key: dGVzdGtleTEyMzQ1Ng==\r\nSec-WebSocket-Version: 13\r\n\r\n")
	br := bufio.NewReader(conn)
	resp := readHTTPResponse(t, br)
	if resp.StatusCode != http.StatusSwitchingProtocols {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("upgrade refused: status=%d body=%q", resp.StatusCode, body)
	}
	_ = resp.Body.Close()
	mustWrite(t, conn, "hello-ws")
	echo := make([]byte, len("hello-ws"))
	if _, err := io.ReadFull(br, echo); err != nil {
		t.Fatalf("upgrade pump did not deliver: %v", err)
	}
	if string(echo) != "hello-ws" {
		t.Fatalf("echo=%q", echo)
	}
	// The echo target closes after replying; the proxy's half-close must
	// propagate as a FIN to the client, and the client's close then ends the
	// session with CLOSE frames rather than a bare carrier teardown.
	var one [1]byte
	if n, err := br.Read(one[:]); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("after target close read = %d bytes, err=%v; want io.EOF", n, err)
	}
	_ = conn.Close()

	waitForLog(t, logBuf, "role=exit event=close")
	waitForLog(t, logBuf, "role=relay event=close")
	dumped := logBuf.String()
	if strings.Contains(dumped, "carrier lost") {
		t.Fatalf("a clean upgrade close looked like a carrier break:\n%s", dumped)
	}
	if !strings.Contains(dumped, "outcome=closed") {
		t.Fatalf("a clean upgrade close was not recorded as clean:\n%s", dumped)
	}
}
