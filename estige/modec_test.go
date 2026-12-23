package main

// Mode C acceptance (docs/d077 §3/§8): the session rides one streaming
// POST over h2 to an edge that forwards h1.1 to the exit node — evidence E2's
// shape, reproduced locally with an HTTP/2 httptest front and a reverse
// proxy. The relay node's trust stays what production's is: system roots, no
// override knob (VPN-R28/R55); the fronts present the suite's shared test
// root, which TestMain installs via SSL_CERT_FILE before the process's first
// root load (testhelpers_test.go, docs/d090).

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// newHTTP2Front is E2 in miniature: TLS + HTTP/2 at the edge, HTTP/1.1 to
// the backend — newTLSFront with the h2 flag (testhelpers_test.go).
func newHTTP2Front(t *testing.T, backend *httptest.Server) *httptest.Server {
	t.Helper()
	return newTLSFront(t, backend, true)
}

// h2PostUnboundedFetch opens a local CONNECT and pulls one response through a tunnel
// session — the whole client→tunnel→upstream path for one connection.
func h2PostUnboundedFetch(t *testing.T, httpAddr, targetHost string, upPort uint16) {
	t.Helper()
	conn := rawDial(t, httpAddr)
	defer conn.Close()
	mustWrite(t, conn, "CONNECT "+targetHost+":"+strconv.Itoa(int(upPort))+" HTTP/1.1\r\nHost: "+targetHost+"\r\n\r\n"+
		"GET /mode-c HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n")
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
	if resp.StatusCode != http.StatusOK || string(body) != "hello-h2-post" || resp.Header.Get("X-Upstream") != "yes" {
		t.Fatalf("status=%d body=%q upstream-header=%q", resp.StatusCode, body, resp.Header.Get("X-Upstream"))
	}
}

func TestH2PostUnboundedEndToEndOverHTTP2Front(t *testing.T) {
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Upstream", "yes")
		_, _ = io.WriteString(w, "hello-h2-post")
	}))
	upPort := portOf(t, upstream.Listener.Addr().String())

	s := newTunnelServer(t, true, egressConfig{
		AdditionalAllowedCidrs: []string{"127.0.0.0/8"},
		Ports:                  []uint16{upPort},
	})
	backend := newHTTPServer(t, s)

	front := newHTTP2Front(t, backend)

	fu, err := url.Parse(front.URL)
	if err != nil {
		t.Fatal(err)
	}
	fu.Scheme = "wss"
	fu.Path = tunnelPath
	writeTestRelayJSON(t, fu.String())
	t.Setenv(envClientLabel, "mode-c-e2e")

	httpAddr := freeLoopbackAddr(t)
	socksAddr := freeLoopbackAddr(t)
	cfg, err := relayConfigFromEnv(httpAddr, socksAddr, "", false, false)
	if err != nil {
		t.Fatal(err)
	}
	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	relayDone := make(chan error, 1)
	go func() { relayDone <- runRelayNode(runCtx, cfg) }()

	logBuf := captureLog(t)
	waitForHealth(t, "http://"+httpAddr+healthPath)

	t.Run("one session carries a full CONNECT exchange over h2-post-unbounded", func(t *testing.T) {
		h2PostUnboundedFetch(t, httpAddr, testTargetAlias, upPort)
	})

	t.Run("six concurrent sessions — the browser's parallel-connection count", func(t *testing.T) {
		// d077 L3 is a gateway-side measurement; this is the local half of
		// the same claim: nothing in the code serializes sessions, and six
		// POST carriers must run at once without stalls.
		var wg sync.WaitGroup
		fail := make(chan string, 6)
		for range 6 {
			wg.Go(func() {
				conn := rawDial(t, httpAddr)
				defer conn.Close()
				mustWrite(t, conn, "CONNECT "+testTargetAlias+":"+strconv.Itoa(int(upPort))+" HTTP/1.1\r\nHost: "+testTargetAlias+"\r\n\r\n"+
					"GET /p HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n")
				br := bufio.NewReader(conn)
				status, err := br.ReadString('\n')
				if err != nil || !strings.Contains(status, " 200 ") {
					fail <- "CONNECT: " + strings.TrimSpace(status) + " err=" + fmt.Sprint(err)
					return
				}
				resp := readHTTPResponse(t, br)
				defer resp.Body.Close()
				body, _ := io.ReadAll(resp.Body)
				if string(body) != "hello-h2-post" {
					fail <- "body=" + string(body)
				}
			})
		}
		wg.Wait()
		close(fail)
		for f := range fail {
			t.Errorf("concurrent session failed: %s", f)
		}
	})

	t.Run("both carriers are visible in the logs", func(t *testing.T) {
		// d077 §4: transport is operational debugging data. The server saw
		// a POST (the edge stripped the ALPN evidence); the relay node saw h2.
		waitForLog(t, logBuf, "transport=h2-post-unbounded")
		waitForLog(t, logBuf, "transport=h2-post-unbounded")
		dumped := logBuf.String()
		assertNoAdmissionMaterial(t, dumped)
		if strings.Contains(dumped, encodeCert(testV5CertDER)) {
			t.Fatalf("token leaked into the log:\n%s", dumped)
		}
	})

	cancel()
	if err := <-relayDone; err != nil {
		t.Fatalf("runRelayNode: %v", err)
	}
}

// TestH2UnboundedCloseFlushesQueuedFrames: a frame still queued in the h2
// client transport when the session ends must reach the peer before the
// carrier closes; otherwise the peer sees EOF instead of the terminal frame
// and holds the session for its pause window (d271).
func TestH2UnboundedCloseFlushesQueuedFrames(t *testing.T) {
	gotBody := make(chan []byte, 1)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = http.NewResponseController(w).EnableFullDuplex()
		w.WriteHeader(http.StatusOK)
		_ = http.NewResponseController(w).Flush()
		body, err := io.ReadAll(r.Body)
		if err == nil {
			gotBody <- body
		}
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	srv.TLS.Certificates = []tls.Certificate{testTLSCert}
	t.Cleanup(srv.Close)

	tr := &http.Transport{
		ForceAttemptHTTP2: true,
		TLSClientConfig:   tunnelTLSConfig("127.0.0.1", []string{"h2", protoHTTP11}, false),
	}
	t.Cleanup(tr.CloseIdleConnections)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pr, pw := io.Pipe()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, pr)
	if err != nil {
		t.Fatal(err)
	}
	respCh := make(chan *http.Response, 1)
	errCh := make(chan error, 1)
	go func() {
		//nolint:bodyclose // ownership passes with respCh to the test consumer
		resp, err := (&http.Client{Transport: tr}).Do(req)
		if err != nil {
			errCh <- err
			return
		}
		respCh <- resp
	}()
	var resp *http.Response
	select {
	case resp = <-respCh:
	case err := <-errCh:
		t.Fatalf("POST session: %v", err)
	}
	defer resp.Body.Close()

	carrier := &h2UnboundedStream{body: resp.Body, pipe: pw, tr: tr, id: "close-flush", bodyDone: make(chan struct{})}
	payload := make([]byte, maxFramePayload)
	for i := range payload {
		payload[i] = byte(i * 7)
	}
	if err := carrier.writeTunnelMsg(payload); err != nil {
		t.Fatalf("write queued frame: %v", err)
	}
	if err := carrier.Close(); err != nil {
		t.Fatalf("close carrier: %v", err)
	}

	select {
	case got := <-gotBody:
		if !bytes.Equal(got, payload) {
			t.Fatalf("peer received %d bytes, want the full %d-byte queued frame", len(got), len(payload))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("peer never received the queued frame before the carrier closed")
	}
}

func TestH2PostUnboundedArrivalIsAuthenticatedAndCamouflaged(t *testing.T) {
	s := newTunnelServer(t, true, egressConfig{AdditionalAllowedCidrs: []string{"127.0.0.0/8"}})
	backend := newHTTPServer(t, s)
	target := backend.URL + tunnelPath

	t.Run("wrong credential on a POST is the camouflage 404", func(t *testing.T) {
		req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, target, strings.NewReader("not-a-frame"))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+strings.Repeat("x", 16))
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("unauthenticated POST answered %d, want 404 (VPN-R34)", resp.StatusCode)
		}
		if strings.Contains(string(body), tunnelPath) {
			t.Fatalf("404 body echoes the tunnel path: %s", body)
		}
	})

	t.Run("no credential at all is the same 404", func(t *testing.T) {
		req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, target, strings.NewReader("x"))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/octet-stream")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("anonymous POST answered %d, want 404", resp.StatusCode)
		}
	})

	t.Run("a valid credential passes admission and opens the body carrier", func(t *testing.T) {
		req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, target, strings.NewReader("x"))
		if err != nil {
			t.Fatal(err)
		}
		applyTestV5Headers(t, req.Header)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("authenticated POST answered %d, want 200", resp.StatusCode)
		}
		// Admission is complete; the raw body cannot finish the inner TLS
		// handshake, so no session record is expected from this probe.
	})
}
