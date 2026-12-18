// forward.go — the cleartext forward-proxy branch of the relay's loopback
// surface (docs/d103): absolute-form http:// and ws:// requests are parsed,
// rewritten to origin-form, and answered from ONE tunneled exchange.
//
// WHY this exists at all: the chain step (d095) exports the conventional
// HTTP_PROXY spelling, and a client honoring it for a cleartext URL sends
// absolute-form — before d103 that died on a 405, so plain http:// never
// reached the vpn-exit despite the env spelling promising a route.
//
// WHY parsing costs no visibility (the accounting that let the blind-pump
// requirement drop): the bytes were already in this process's address
// space, and an http:// origin sees plaintext by construction. The property
// that binds instead is party-visibility — loopback-only listeners
// (VPN-R23), the tunnel's TLS on the relay↔exit leg (framing untouched),
// and the exit's egress table as the only egress policy. d080's
// never-consults-a-host-set half keeps its teeth here: this branch consults
// no host table, only the address the client itself addressed.
//
// WHAT STAYS FORBIDDEN HERE (VPN-R25): https:// and wss:// absolute-form
// requests are NOT forwarded — the relay terminates no TLS for any target,
// so those keep riding CONNECT as opaque bytes (ServeHTTP's 405 says so).
package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"sync"
	"time"
)

// handleForward is d103's branch: tunnel first, then one ordinary HTTP
// exchange over it — never a direct dial (VPN-R26), never a local name
// lookup (the exit resolves and pins, VPN-R22), never a second exchange on
// the same pinned tunnel (the client connection closes with the response).
func (c *relayNode) handleForward(w http.ResponseWriter, r *http.Request) {
	target := forwardTarget(r.URL)
	// d171's parsed door: while the switch is on, this branch refuses before
	// any tunnel opens, because here the relay KNOWS the exchange is
	// cleartext by construction. The blind doors keep their shape and get a
	// first-bytes guard instead (degraded.go).
	if c.cfg.insecureExit {
		c.refusedRecord(target, viaHTTP, accessURI(r), "degraded-cleartext")
		writeProblem(w, r, http.StatusForbidden, "degraded-forward-refused",
			"This relay refuses cleartext HTTP while -insecure-exit is set (docs/d171)",
			errors.New("the parsed cleartext-forward door is closed in the degraded posture"))
		return
	}
	// The relay's own gate (d163) runs before the tunnel exists: a target
	// this relay must not relay dies here, in the local problem vocabulary,
	// and no session opens on the exit for it.
	if detail, _ := c.localTargetRefusal(r.URL.Hostname()); detail != "" {
		c.refusedRecord(target, viaHTTP, accessURI(r), errReasonBogon)
		writeProblem(w, r, http.StatusForbidden, "target-refused",
			"This relay refuses that target", errors.New(detail))
		return
	}
	tun, err := c.openTunnel(r.Context(), target)
	if err != nil {
		c.refusedRecord(target, viaHTTP, accessURI(r), tunnelErrReason(err))
		status, code, title := httpStatusForTunnelErr(err)
		writeProblem(w, r, status, code, title, err)
		return
	}
	// One request, one stream: ReverseProxy returns only after the
	// response (or the upgrade pump) finishes, so closing here cannot cut a
	// live exchange — and it is what stops this tunnel from outliving the
	// request that pinned it. Close runs before finish so the close record
	// sees the terminal outcome the exchange reached.
	conn := newTunnelByteConn(r.Context(), tun, target)
	live, finish := c.beginRelaySession(tun, target, viaHTTP, accessURI(r))
	conn.live = live
	defer func() { finish(conn.stats()) }()
	defer func() { _ = conn.Close() }()

	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			// Scheme "http" serves both branches — a ws:// origin is an
			// http:// origin until the upgrade, and the transport only
			// speaks plaintext (the relay still never speaks TLS,
			// VPN-R25). The target carries no path, so the request keeps
			// its own origin-form path and query; SetURL strips Proxy-*
			// and hop-by-hop headers and the client's forwarding headers
			// by construction — d103's "one rewrite, done by a real HTTP
			// message writer".
			pr.SetURL(&url.URL{Scheme: schemeHTTP, Host: r.URL.Host})
			// The addressed host reaches the origin as the client
			// addressed it: Go's server ignores the Host line of an
			// absolute-form request (r.Host = URL host), so this pins
			// that value through our hands instead of leaving it to the
			// transport's derivation (d103: Host preserved).
			pr.Out.Host = pr.In.Host
			// Connection: close on the wire too: the origin must not keep
			// this exchange around either (d103's pinning).
			pr.Out.Close = true
		},
		ModifyResponse: func(resp *http.Response) error {
			// Force the same close on the client side — except a 101,
			// whose handshake has to keep Connection: Upgrade; the
			// hijacked pump then lives exactly as long as that upgrade,
			// closing with it.
			if resp.StatusCode != http.StatusSwitchingProtocols {
				resp.Header.Set("Connection", "close")
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			// A failure after the tunnel opened still answers locally in
			// the tunnel's vocabulary — there is no fallback dial
			// (VPN-R26) and no vocabulary of its own to invent.
			conn.markFailed()
			status, code, title := httpStatusForTunnelErr(err)
			writeProblem(w, r, status, code, title, err)
		},
		Transport: &http.Transport{
			// Zero-value Transport on purpose: Proxy is nil, so the
			// ambient proxy env of a dev host can never redirect a
			// tunneled exchange (the dial IS the tunnel), and keep-alives
			// stay off because the stream underneath is single-use.
			DisableKeepAlives: true,
			DialContext: func(_ context.Context, _, _ string) (net.Conn, error) {
				// addr is deliberately dropped: the stream is already
				// CONNECTed to forwardTarget's address, and dialing or
				// resolving anything here would take resolution away from
				// the exit (VPN-R22) or create the direct path VPN-R26
				// forbids.
				return conn, nil
			},
		},
	}
	// A response-copy failure panics with ErrAbortHandler under an HTTP server
	// (net/http recovers it); mark the local failure before the deferred Close
	// runs so that teardown sends ABORT rather than a clean CLOSE.
	func() {
		defer func() {
			if rec := recover(); rec != nil {
				conn.markFailed()
				panic(rec)
			}
		}()
		rp.ServeHTTP(w, r)
	}()
}

// forwardTarget is the tunnel's CONNECT address for an absolute-form
// cleartext request: the URL's host:port, assuming the cleartext default
// port when the URL carries none (http and ws share it).
func forwardTarget(u *url.URL) string {
	if u.Port() != "" {
		return u.Host
	}
	return net.JoinHostPort(u.Hostname(), "80")
}

// errPeerAborted is the error Read reports after the peer's terminal ABORT
// frame; a reset is not an EOF the HTTP client may read as a complete message.
var errPeerAborted = errors.New("peer aborted the tunnel session")

// tunnelByteConn is the byte-stream view of one established tunnel stream
// for an ordinary http.Transport: DATA frames become Read/Write bytes,
// PING/PONG answer each other exactly as relay() does so the exit's idle
// timer sees this exchange as activity (VPN-R14), and the read deadline
// rides the carrier's own — the only deadline a stream has. The frame
// framing here is what keeps this a client of the tunnel protocol instead
// of a second implementation of it.
//
// Since d271 this adapter also owns the session close vocabulary: a clean
// local end sends CLOSE and waits for the peer's CLOSE, an error sends ABORT,
// and only then does the carrier close. A bare carrier Close made the exit
// read EOF without a terminal frame and hold the target for its pause window
// exactly as the h2 carrier close did.
type tunnelByteConn struct {
	stream  tunnelStream
	target  string // CONNECT address — the RemoteAddr diagnostics show
	pending []byte // unread tail of an oversized DATA frame
	live    *liveSession
	//nolint:containedctx // the request context is the client-disconnect signal the tunnel close path polls (d145)
	requestCtx context.Context // client-disconnect evidence the transport Close arrives before

	mu           sync.Mutex
	changed      chan struct{}
	reading      bool
	drainStarted bool
	peerClosed   bool
	peerAborted  bool
	abort        string // the peer's abort reason name, once its ABORT arrived
	localClosed  bool
	localAborted bool
	failed       bool
	closing      bool
	closed       bool

	writeMu   sync.Mutex
	closeOnce sync.Once
}

func newTunnelByteConn(ctx context.Context, stream tunnelStream, target string) *tunnelByteConn {
	return &tunnelByteConn{stream: stream, target: target, requestCtx: ctx, changed: make(chan struct{})}
}

// notifyLocked broadcasts a state change to Close's await loop; callers hold mu.
func (c *tunnelByteConn) notifyLocked() {
	close(c.changed)
	c.changed = make(chan struct{})
}

func (c *tunnelByteConn) markFailed() {
	c.mu.Lock()
	c.failed = true
	c.notifyLocked()
	c.mu.Unlock()
}

func (c *tunnelByteConn) stats() relayStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := relayStats{abort: c.abort}
	switch {
	case c.peerAborted:
		s.outcome = outcomePeerAbort
	case c.failed:
		s.outcome = outcomeLocalError
	default:
		s.outcome = outcomeClosed
	}
	return s
}

func (c *tunnelByteConn) Read(p []byte) (int, error) {
	if len(c.pending) > 0 {
		return c.readPending(p)
	}
	c.mu.Lock()
	switch {
	case c.peerClosed:
		c.mu.Unlock()
		return 0, io.EOF
	case c.peerAborted:
		c.mu.Unlock()
		return 0, errPeerAborted
	case c.closing || c.closed || c.localAborted:
		c.mu.Unlock()
		return 0, net.ErrClosed
	}
	c.reading = true
	c.notifyLocked()
	c.mu.Unlock()

	for {
		_ = c.stream.setReadDeadline(time.Now().Add(tunnelIdleTimeout))
		msg, err := c.stream.readTunnelMsg()
		if err != nil {
			c.mu.Lock()
			c.reading = false
			c.failed = true
			c.notifyLocked()
			c.mu.Unlock()
			return 0, err
		}
		typ, _, payload, err := decodeFrame(msg)
		if err != nil {
			c.mu.Lock()
			c.reading = false
			c.failed = true
			c.notifyLocked()
			c.mu.Unlock()
			c.stream.protocolViolation()
			return 0, err
		}
		switch typ {
		case frameData:
			c.mu.Lock()
			c.reading = false
			c.pending = payload
			c.notifyLocked()
			c.mu.Unlock()
			return c.readPending(p)
		case frameClose:
			c.mu.Lock()
			c.reading = false
			c.peerClosed = true
			c.notifyLocked()
			c.mu.Unlock()
			return 0, io.EOF
		case frameAbort:
			c.mu.Lock()
			c.reading = false
			c.peerAborted = true
			// The reason byte is vocabulary, not payload (VPN-R19), and it is
			// the only thing that explains the outcome: keep it for the close
			// record rather than dropping it here (d271).
			if len(payload) == 1 {
				c.abort = abortReasonName(payload[0])
			}
			c.notifyLocked()
			c.mu.Unlock()
			return 0, errPeerAborted
		case framePing:
			if err := sendFrame(c.stream, framePong, payload); err != nil {
				c.mu.Lock()
				c.reading = false
				c.failed = true
				c.notifyLocked()
				c.mu.Unlock()
				return 0, err
			}
		case framePong:
			// Activity evidence only; the deadline above consumed it.
		default:
			c.mu.Lock()
			c.reading = false
			c.failed = true
			c.notifyLocked()
			c.mu.Unlock()
			c.stream.protocolViolation()
			return 0, errors.New("session control frame during cleartext exchange")
		}
	}
}

func (c *tunnelByteConn) readPending(p []byte) (int, error) {
	n := copy(p, c.pending)
	c.pending = c.pending[n:]
	if c.live != nil {
		c.live.addDown(int64(n))
	}
	return n, nil
}

// Write frames at most one frame per chunk, the same bound relay() uses —
// an unbounded net.Conn write must not exceed maxFramePayload.
func (c *tunnelByteConn) Write(p []byte) (int, error) {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	c.mu.Lock()
	switch {
	case c.closing || c.closed || c.localClosed || c.localAborted:
		c.mu.Unlock()
		return 0, net.ErrClosed
	case c.peerAborted:
		c.mu.Unlock()
		return 0, errPeerAborted
	}
	c.mu.Unlock()

	total := 0
	for len(p) > 0 {
		n := min(len(p), maxFramePayload)
		if err := sendFrame(c.stream, frameData, p[:n]); err != nil {
			c.mu.Lock()
			c.failed = true
			c.notifyLocked()
			c.mu.Unlock()
			return total, err
		}
		if c.live != nil {
			c.live.addUp(int64(n))
		}
		total += n
		p = p[n:]
	}
	return total, nil
}

// CloseWrite is the half-close the upgrade copier calls when the local side
// reaches EOF: send CLOSE once and keep the read direction (and the carrier)
// alive until the peer's terminal frame or Close.
func (c *tunnelByteConn) CloseWrite() error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	c.mu.Lock()
	if c.localClosed || c.localAborted || c.peerAborted || c.closing || c.closed {
		c.mu.Unlock()
		return nil
	}
	c.localClosed = true
	c.notifyLocked()
	c.mu.Unlock()
	if err := sendFrame(c.stream, frameClose, nil); err != nil {
		c.mu.Lock()
		c.failed = true
		c.notifyLocked()
		c.mu.Unlock()
		return err
	}
	return nil
}

// Close ends the session with the vocabulary the exit understands: a clean
// exchange sends CLOSE and waits (bounded) for the peer's CLOSE so the exit's
// target can finish; any error or cancellation sends ABORT so the target is
// reset instead of read as a complete stream. Only then is the carrier closed.
func (c *tunnelByteConn) Close() error {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closing = true
		c.notifyLocked()
		c.mu.Unlock()

		c.writeMu.Lock()
		c.mu.Lock()
		// The transport can call Close as soon as the client-facing request
		// context cancels, before ReverseProxy returns with the copy error; a
		// canceled exchange is an abort even when Close is the first observer.
		if c.requestCtx != nil && c.requestCtx.Err() != nil {
			c.failed = true
		}
		failed := c.failed
		peerAborted := c.peerAborted
		localClosed := c.localClosed
		localAborted := c.localAborted
		c.mu.Unlock()
		switch {
		case localAborted || peerAborted:
		case failed:
			c.mu.Lock()
			c.localAborted = true
			c.notifyLocked()
			c.mu.Unlock()
			sendAbort(c.stream, abortLocalError)
		case !localClosed:
			c.mu.Lock()
			c.localClosed = true
			c.notifyLocked()
			c.mu.Unlock()
			if err := sendFrame(c.stream, frameClose, nil); err != nil {
				c.mu.Lock()
				c.failed = true
				c.notifyLocked()
				c.mu.Unlock()
			}
		}
		c.writeMu.Unlock()

		c.mu.Lock()
		wait := !c.failed && !c.peerClosed && !c.peerAborted && !c.localAborted
		c.mu.Unlock()
		if wait {
			c.awaitPeerClose()
		}

		c.mu.Lock()
		c.closed = true
		c.notifyLocked()
		c.mu.Unlock()
		_ = c.stream.Close()
	})
	return nil
}

// awaitPeerClose waits for the peer's terminal frame after our CLOSE, draining
// frames when no Read is in flight so a reader parked at the transport layer
// cannot make the exit look like a truncated carrier. The bound is the same
// close grace the h2 carrier uses; past it the carrier is treated as gone.
func (c *tunnelByteConn) awaitPeerClose() {
	timer := time.NewTimer(carrierCloseGrace)
	defer timer.Stop()
	for {
		c.mu.Lock()
		if c.peerClosed || c.peerAborted || c.failed || c.closed {
			c.mu.Unlock()
			return
		}
		startDrain := !c.reading && !c.drainStarted
		if startDrain {
			c.drainStarted = true
			c.reading = true
		}
		changed := c.changed
		c.mu.Unlock()
		if startDrain {
			go c.drainPeer()
		}
		select {
		case <-changed:
		case <-timer.C:
			return
		}
	}
}

func (c *tunnelByteConn) drainPeer() {
	defer func() {
		c.mu.Lock()
		c.reading = false
		c.notifyLocked()
		c.mu.Unlock()
	}()
	for {
		_ = c.stream.setReadDeadline(time.Now().Add(tunnelIdleTimeout))
		msg, err := c.stream.readTunnelMsg()
		if err != nil {
			c.mu.Lock()
			c.failed = true
			c.notifyLocked()
			c.mu.Unlock()
			return
		}
		typ, _, payload, err := decodeFrame(msg)
		if err != nil {
			c.mu.Lock()
			c.failed = true
			c.notifyLocked()
			c.mu.Unlock()
			c.stream.protocolViolation()
			return
		}
		switch typ {
		case frameData:
			// The local HTTP exchange already completed; trailing bytes are
			// drained rather than delivered to a transport that closed.
		case frameClose:
			c.mu.Lock()
			c.peerClosed = true
			c.notifyLocked()
			c.mu.Unlock()
			return
		case frameAbort:
			c.mu.Lock()
			c.peerAborted = true
			c.notifyLocked()
			c.mu.Unlock()
			return
		case framePing:
			if err := sendFrame(c.stream, framePong, payload); err != nil {
				c.mu.Lock()
				c.failed = true
				c.notifyLocked()
				c.mu.Unlock()
				return
			}
		case framePong:
		default:
			c.mu.Lock()
			c.failed = true
			c.notifyLocked()
			c.mu.Unlock()
			c.stream.protocolViolation()
			return
		}
	}
}

func (c *tunnelByteConn) LocalAddr() net.Addr               { return tunnelAddr("tunnel") }
func (c *tunnelByteConn) RemoteAddr() net.Addr              { return tunnelAddr(c.target) }
func (c *tunnelByteConn) SetDeadline(t time.Time) error     { return c.stream.setReadDeadline(t) }
func (c *tunnelByteConn) SetReadDeadline(t time.Time) error { return c.stream.setReadDeadline(t) }
func (c *tunnelByteConn) SetWriteDeadline(time.Time) error  { return nil }

// tunnelAddr is a diagnostic net.Addr for the stream side of the
// exchange — a tunnel endpoint has no socket address to report.
type tunnelAddr string

func (a tunnelAddr) Network() string { return "tunnel" }
func (a tunnelAddr) String() string  { return string(a) }
