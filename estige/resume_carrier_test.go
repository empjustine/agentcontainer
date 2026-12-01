// resume_carrier_test.go — the production shape of d271: a real relay node, a
// real exit, real carriers, and a chain hop that dies mid-transfer.
//
// resume_test.go proves the wrapper and the exit's registry. This file proves
// what the user actually gets: a local application whose CONNECT never breaks
// while the carrier under it is replaced, with no byte lost and none delivered
// twice. It rides the chain proxy (docs/d094) only because that is where a test
// can cut the wire — the relay's reconnect dials through the same chain, which
// is what makes the second carrier reachable without a test hook in production
// code.
package main

import (
	"bufio"
	"bytes"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// newSmokingChainProxy is newCONNECTChainProxy with a wire cut injected: the
// first hop that carries smokeAfter bytes upstream→client has both its sockets
// closed there, which is what a carrier's TCP connection dying looks like from
// the relay's side. A smoke is claimed once, so the reconnect's own hops pass
// untouched and a resume can bind.
//
// The budget is deliberately far above a TLS handshake: the ALPN probe rides
// the chain too (d094), and the probe must not be the hop that dies.
func newSmokingChainProxy(t *testing.T, smokeAfter int64) (string, func() int) {
	t.Helper()
	var mu sync.Mutex
	smokes := 0
	claimSmoke := func() bool {
		mu.Lock()
		defer mu.Unlock()
		if smokes > 0 {
			return false
		}
		smokes++
		return true
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "want CONNECT", http.StatusMethodNotAllowed)
			return
		}
		up, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(r.Context(), "tcp", r.Host)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		conn, brw, err := http.NewResponseController(w).Hijack()
		if err != nil {
			_ = up.Close()
			return
		}
		if _, err := brw.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			_ = up.Close()
			_ = conn.Close()
			return
		}
		_ = brw.Flush()
		go func() { _, _ = io.Copy(up, conn); _ = up.Close(); _ = conn.Close() }()
		go func() {
			// Upstream→client is the direction the cut happens in: a carrier's
			// read stops exactly like a peer that stopped answering.
			if _, err := io.CopyN(conn, up, smokeAfter); err == nil {
				if claimSmoke() {
					_ = conn.Close()
					_ = up.Close()
					return
				}
				_, _ = io.Copy(conn, up)
			}
			_ = conn.Close()
			_ = up.Close()
		}()
	}))
	t.Cleanup(srv.Close)
	return srv.URL, func() int {
		mu.Lock()
		defer mu.Unlock()
		return smokes
	}
}

// connectAndRead opens one local CONNECT through the relay node and returns the
// whole upstream body — the local application in the shape d271 protects.
func connectAndRead(t *testing.T, httpAddr, targetHost string, upPort uint16) []byte {
	t.Helper()
	conn := rawDial(t, httpAddr)
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(60 * time.Second))
	mustWrite(t, conn, "CONNECT "+targetHost+":"+strconv.Itoa(int(upPort))+" HTTP/1.1\r\nHost: "+targetHost+":"+strconv.Itoa(int(upPort))+"\r\n\r\n"+
		"GET /long HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n")
	br := bufio.NewReader(conn)
	status, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("CONNECT status: %v", err)
	}
	if !strings.Contains(status, " 200 ") {
		t.Fatalf("CONNECT refused: %q", status)
	}
	resp := readHTTPResponse(t, br)
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("the local application's stream broke: %v", err)
	}
	return body
}

// TestRelaySessionSurvivesACarrierBreak is d271 end to end: a 256 KiB body
// crosses a carrier that dies 32 KiB in, and arrives complete, in order, and
// exactly once — over a single upstream connection, on a local CONNECT that
// never noticed.
func TestRelaySessionSurvivesACarrierBreak(t *testing.T) {
	const (
		bodySize   = 256 << 10
		chunkSize  = 4 << 10
		smokeAfter = 32 << 10 // far above a TLS handshake, so the ALPN probe survives
	)
	// Position-dependent bytes: a duplicated or lost span shows up as a
	// mismatch at its offset instead of masking itself.
	body := make([]byte, bodySize)
	for i := range body {
		body[i] = byte(i * 7)
	}

	var upstreamConns atomic.Int32
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamConns.Add(1)
		w.Header().Set("X-Upstream", "yes")
		for off := 0; off < len(body); off += chunkSize {
			end := min(off+chunkSize, len(body))
			if _, err := w.Write(body[off:end]); err != nil {
				return
			}
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
		}
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())
	backend := tunnelTestServer(t, upstream)

	// An h2 edge, so the ladder's first rung is the h2-post-unbounded carrier —
	// the one a browser-facing edge actually serves (d077/d222).
	front := newTLSFront(t, backend, true)

	proxyURL, smokeCount := newSmokingChainProxy(t, smokeAfter)
	clearChainEnv(t)
	t.Setenv("https_proxy", proxyURL)

	logBuf := captureLog(t)
	httpAddr, stop := wireRelayNode(t, front.URL+tunnelPath)
	defer stop()

	got := connectAndRead(t, httpAddr, testTargetAlias, upPort)
	if !bytes.Equal(got, body) {
		t.Fatalf("body mismatch after the carrier break: got %d bytes, want %d (first difference at %d)",
			len(got), len(body), firstDifference(got, body))
	}
	if n := upstreamConns.Load(); n != 1 {
		t.Fatalf("the target saw %d connections, want 1: the session must not restart the application", n)
	}
	if n := smokeCount(); n != 1 {
		t.Fatalf("the chain cut %d carriers, want exactly 1", n)
	}
	waitForLog(t, logBuf, "resumed on "+carrierH2Unbounded)
	if !strings.Contains(logBuf.String(), "carrier lost") {
		t.Fatalf("expected the break in the log before the resume:\n%s", logBuf.String())
	}
	// A clean end still ends the session at both nodes, and it ends it as
	// clean: the abort vocabulary must not swallow an ordinary close (d271).
	// Both records are waited for before the relay node stops, so the teardown
	// cannot be what ends the session.
	waitForLog(t, logBuf, "role=exit event=close")
	waitForLog(t, logBuf, "role=relay event=close")
	if !strings.Contains(logBuf.String(), "outcome=closed") {
		t.Fatalf("a clean end was not recorded as clean:\n%s", logBuf.String())
	}
}

func firstDifference(got, want []byte) int {
	for i := range want {
		if i >= len(got) || got[i] != want[i] {
			return i
		}
	}
	return len(want)
}

// TestCarrierBreakTestNeedsTheCut keeps the harness honest: with a chain hop
// that never reaches its budget the same exchange must complete WITHOUT a
// resume, so a passing resume test cannot be evidence of a resume that never
// happened.
func TestCarrierBreakTestNeedsTheCut(t *testing.T) {
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Upstream", "yes")
		_, _ = io.WriteString(w, "short")
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())
	backend := tunnelTestServer(t, upstream)
	front := newTLSFront(t, backend, false)

	// A budget no carrier reaches in this exchange, so nothing is cut.
	proxyURL, smokeCount := newSmokingChainProxy(t, 1<<20)
	clearChainEnv(t)
	t.Setenv("https_proxy", proxyURL)
	logBuf := captureLog(t)
	httpAddr, stop := wireRelayNode(t, front.URL+tunnelPath)
	defer stop()

	conn := rawDial(t, httpAddr)
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	mustWrite(t, conn, "CONNECT "+testTargetAlias+":"+strconv.Itoa(int(upPort))+" HTTP/1.1\r\nHost: "+testTargetAlias+"\r\n\r\n"+
		"GET /short HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n")
	br := bufio.NewReader(conn)
	if status, err := br.ReadString('\n'); err != nil || !strings.Contains(status, " 200 ") {
		t.Fatalf("CONNECT: %q %v", status, err)
	}
	resp := readHTTPResponse(t, br)
	got, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if string(got) != "short" {
		t.Fatalf("body = %q", got)
	}
	if n := smokeCount(); n != 0 {
		t.Fatalf("the chain cut %d carriers, want 0", n)
	}
	if strings.Contains(logBuf.String(), "resumed on") {
		t.Fatalf("a resume was logged for an unbroken carrier:\n%s", logBuf.String())
	}
}
