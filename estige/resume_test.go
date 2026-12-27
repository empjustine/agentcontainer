// resume_test.go — the session outliving its carrier (docs/d271).
//
// Three levels, on purpose. The ring and the offset codec are arithmetic and
// are tested alone; the wrapper is tested against a carrier the test can cut,
// which is the only way to prove a parked reader wakes on the next frame rather
// than on an error; and the exit is tested through its real carriers, because
// the registry, the admission proof and the resume preamble are exactly the
// parts a unit test would have to fake.
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// The replay ring (session offsets, not bytes)
// ---------------------------------------------------------------------------

// TestReplayRingTrimsOnlyAcknowledgedFrames: the ring's base is the offset of
// the oldest frame still held, so a peer's checkpoint drops a whole prefix and
// never a partial frame — the property the resume preamble relies on when it
// answers with a receiver's offset (d271).
func TestReplayRingTrimsOnlyAcknowledgedFrames(t *testing.T) {
	var r replayRing
	frames := [][]byte{{1, 2, 3}, {4, 5}, {6}}
	var off uint64
	for _, f := range frames {
		off += uint64(len(f))
		r.push(f, off)
	}
	if r.base != 0 || r.bytes != 6 || len(r.frames) != 3 {
		t.Fatalf("after push: base=%d bytes=%d frames=%d", r.base, r.bytes, len(r.frames))
	}

	// An offset in the middle of a frame trims nothing: the peer's offset is a
	// frame boundary or it is stale.
	r.trim(2)
	if len(r.frames) != 3 || r.base != 0 {
		t.Fatalf("partial trim dropped frames: base=%d frames=%d", r.base, len(r.frames))
	}

	r.trim(3)
	if r.base != 3 || len(r.frames) != 2 || r.bytes != 3 {
		t.Fatalf("after trim(3): base=%d bytes=%d frames=%d", r.base, r.bytes, len(r.frames))
	}
	if _, end, ok := r.next(3); !ok || end != 5 {
		t.Fatalf("next(3) = end %d ok %v, want the frame ending at 5", end, ok)
	}

	r.trim(6)
	if len(r.frames) != 0 || r.base != 6 || r.bytes != 0 {
		t.Fatalf("after full trim: base=%d bytes=%d frames=%d", r.base, r.bytes, len(r.frames))
	}
	// A ring emptied by acknowledgements still knows where it stands: the next
	// frame's base is its own start, which is what a resume flush begins at.
	r.push([]byte{7, 8}, 8)
	if r.base != 6 {
		t.Fatalf("base after a trimmed-empty push = %d, want 6", r.base)
	}
}

// ---------------------------------------------------------------------------
// The wrapper, against a carrier the test cuts
// ---------------------------------------------------------------------------

// testLink is a carrier pair the test can break: writes complete without a
// reader (as a real carrier's do), and cut() kills both ends at once, which is
// what a dropped TCP connection does and what net.Pipe cannot model.
type testLink struct {
	a2b, b2a chan []byte
	dead     chan struct{}
	once     sync.Once
}

type testCarrier struct {
	link *testLink
	in   chan []byte
	out  chan []byte
}

func newTestCarriers() (*testCarrier, *testCarrier) {
	l := &testLink{
		a2b:  make(chan []byte, 256),
		b2a:  make(chan []byte, 256),
		dead: make(chan struct{}),
	}
	return &testCarrier{link: l, in: l.b2a, out: l.a2b},
		&testCarrier{link: l, in: l.a2b, out: l.b2a}
}

func (c *testCarrier) readTunnelMsg() ([]byte, error) {
	// What already arrived is delivered even after the cut: a carrier that
	// loses its link still had the bytes it had.
	select {
	case msg := <-c.in:
		return msg, nil
	default:
	}
	select {
	case msg := <-c.in:
		return msg, nil
	case <-c.link.dead:
		return nil, net.ErrClosed
	}
}

func (c *testCarrier) writeTunnelMsg(msg []byte) error {
	// A dead link fails the write even though the buffer would take it — the
	// property the wrapper's break detection depends on.
	select {
	case <-c.link.dead:
		return net.ErrClosed
	default:
	}
	select {
	case c.out <- msg:
		return nil
	case <-c.link.dead:
		return net.ErrClosed
	}
}

func (c *testCarrier) setReadDeadline(time.Time) error { return nil }
func (c *testCarrier) protocolViolation()              {}
func (c *testCarrier) transport() string               { return carrierWebSocket }
func (c *testCarrier) sessionID() string               { return "testsession" }
func (c *testCarrier) Close() error {
	c.link.once.Do(func() { close(c.link.dead) })
	return nil
}

func mustFrame(t *testing.T, typ byte, payload string) []byte {
	t.Helper()
	msg, err := encodeFrame(typ, tunnelStreamV1, []byte(payload))
	if err != nil {
		t.Fatalf("encode frame %d: %v", typ, err)
	}
	return msg
}

// TestResumeStreamHidesACarrierBreak is the whole point of d271 in one test: a
// reader parked when the carrier dies returns the NEXT frame, not an error, and
// the session's offsets prove nothing was duplicated or lost across the break.
func TestResumeStreamHidesACarrierBreak(t *testing.T) {
	relayCarrier, exitCarrier := newTestCarriers()
	exit := newResumeStreamExit("testsession", "keyid", exitCarrier)

	// The relay's redial answers the resume preamble on the exit's half of a
	// fresh carrier, exactly as the real one does: RESUME_OK(recv), then the
	// session attaches to both ends.
	redial := func(recv uint64) (tunnelStream, uint64, error) {
		a, b := newTestCarriers()
		answered := make(chan error, 1)
		go func() { answered <- exit.attachResume(b, recv) }()
		msg, err := readTunnelFrame(a)
		if err != nil {
			return nil, 0, err
		}
		typ, _, payload, err := decodeFrame(msg)
		if err != nil || typ != frameResumeOK {
			return nil, 0, errors.New("expected RESUME_OK")
		}
		peerOff, err := decodeOffset(payload)
		if err != nil {
			return nil, 0, err
		}
		if err := <-answered; err != nil {
			return nil, 0, err
		}
		return a, peerOff, nil
	}
	relay := newResumeStreamRelay("testsession", relayCarrier, func() {}, redial)

	first := mustFrame(t, frameData, "one")
	if err := relay.writeTunnelMsg(first); err != nil {
		t.Fatalf("write before the break: %v", err)
	}
	if msg, err := exit.readTunnelMsg(); err != nil || string(msg) != string(first) {
		t.Fatalf("read before the break = %q, %v", msg, err)
	}
	// Neither side checked in, so both rings still hold that frame: the resume
	// handshake's offsets — not the checkpoints — are what keep it from being
	// delivered twice.
	_ = exitCarrier.Close()
	_ = relayCarrier.Close()

	written := make(chan error, 1)
	go func() { written <- relay.writeTunnelMsg(mustFrame(t, frameData, "two")) }()
	typ, payload, err := readSessionFrame(exit)
	if err != nil {
		t.Fatalf("the parked reader returned an error instead of the next frame: %v", err)
	}
	if typ != frameData || payload != "two" {
		t.Fatalf("after the break the reader got frame %d %q, want DATA \"two\"", typ, payload)
	}
	if err := <-written; err != nil {
		t.Fatalf("write across the break: %v", err)
	}

	// The other direction runs on the same new carrier.
	if err := exit.writeTunnelMsg(mustFrame(t, frameData, "three")); err != nil {
		t.Fatalf("exit write after the resume: %v", err)
	}
	if typ, payload, err = readSessionFrame(relay); err != nil || typ != frameData || payload != "three" {
		t.Fatalf("relay read after the resume = frame %d %q, %v", typ, payload, err)
	}

	// Nothing was replayed into the session: each side's offset counts exactly
	// the frames written to it. The exit's peer offset is what the relay
	// reported in its RESUME — zero, because the relay had received nothing
	// yet — and that stale report is why the exit's ring still holds its own
	// frames rather than having dropped them.
	wantExit := uint64(len(mustFrame(t, frameData, "one")) + len(mustFrame(t, frameData, "two")))
	wantRelay := uint64(len(mustFrame(t, frameData, "three")))
	exit.mu.Lock()
	gotRecv, gotPeer := exit.recvOff, exit.peerOff
	exit.mu.Unlock()
	relay.mu.Lock()
	gotRelayRecv := relay.recvOff
	relay.mu.Unlock()
	if gotRecv != wantExit || gotRelayRecv != wantRelay {
		t.Fatalf("session offsets after the resume: exit recv=%d want %d, relay recv=%d want %d",
			gotRecv, wantExit, gotRelayRecv, wantRelay)
	}
	if gotPeer != 0 {
		t.Fatalf("exit peer offset = %d, want the relay's report of 0", gotPeer)
	}

	_ = exit.Close()
	_ = relay.Close()
}

// TestResumeAnswerIsTheTakeover: RESUME_OK is a promise this side cannot take
// back, because the relay reads one frame and replays onto that carrier. So a
// session that cannot bind it answers with NOTHING — never OK and then an error
// on the same carrier, which would send the replay into a carrier already being
// dropped (d271).
func TestResumeAnswerIsTheTakeover(t *testing.T) {
	for _, tc := range []struct {
		name  string
		end   func(*resumeStream)
		again bool
	}{
		{name: "closed", end: func(w *resumeStream) { w.fail(errResumeExpired) }},
		{name: "busy", again: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			session, exitCarrier := newTestCarriers()
			exit := newResumeStreamExit("testsession", "keyid", exitCarrier)
			_ = session
			if tc.end != nil {
				tc.end(exit)
			}
			peer, fresh := newTestCarriers()
			err := exit.attachResume(fresh, 0)
			if err == nil {
				t.Fatal("a session that cannot bind the carrier answered the resume")
			}
			if tc.again && !errors.Is(err, errSessionBusy) {
				t.Fatalf("attach to a live session = %v, want errSessionBusy", err)
			}
			if tc.end != nil && !errors.Is(err, errResumeExpired) {
				t.Fatalf("attach to an expired session = %v, want errResumeExpired", err)
			}
			// The carrier is where the promise would have gone out: it must still
			// be silent, and still be the peer's to keep.
			select {
			case msg := <-peer.in:
				typ, _, payload, _ := decodeFrame(msg)
				t.Fatalf("a refused resume wrote frame %d (%q) to the carrier", typ, payload)
			case <-time.After(50 * time.Millisecond):
			}
		})
	}
}

// readSessionFrame reads one session frame, discarding the checkpoints the
// session layer consumes and never numbers — readTunnelMsg's own rule, which is
// why a test's offsets match the exit's.
func readSessionFrame(s tunnelStream) (byte, string, error) {
	for {
		msg, err := readTunnelFrame(s)
		if err != nil {
			return 0, "", err
		}
		typ, _, payload, err := decodeFrame(msg)
		if err != nil {
			return 0, "", err
		}
		if typ == frameAck {
			continue
		}
		return typ, string(payload), nil
	}
}

// TestAbortWaitsForInFlightWriteInsteadOfDropping: an ABORT that arrives while a
// checkpoint or keepalive holds the session's write lock must wait for its turn,
// not be dropped into a bare carrier EOF that makes the peer hold the session.
func TestAbortWaitsForInFlightWriteInsteadOfDropping(t *testing.T) {
	relayCarrier, exitCarrier := newTestCarriers()
	exit := newResumeStreamExit("testsession", "keyid", exitCarrier)
	relay := newResumeStreamRelay("testsession", relayCarrier, func() {}, nil)

	// Hold the lock the way an in-flight frame write does.
	relay.wmu.Lock()
	sent := make(chan struct{})
	go func() {
		sendAbort(relay, abortLocalError)
		close(sent)
	}()
	select {
	case <-sent:
		t.Fatal("sendAbort returned while the write lock was held — the abort was dropped")
	case <-time.After(50 * time.Millisecond):
	}
	relay.wmu.Unlock()

	select {
	case <-sent:
	case <-time.After(2 * time.Second):
		t.Fatal("sendAbort never completed after the lock was released")
	}
	typ, payload, err := readSessionFrame(exit)
	if err != nil {
		t.Fatalf("exit read: %v", err)
	}
	if typ != frameAbort || len(payload) != 1 || payload[0] != abortLocalError {
		t.Fatalf("exit got frame %d payload %v, want ABORT(local-error)", typ, []byte(payload))
	}
	_ = exit.Close()
	_ = relay.Close()
}

// ---------------------------------------------------------------------------
// The exit, through its real carriers
// ---------------------------------------------------------------------------

// resumeTestSession is a fixed session id: the exit honours a well-formed one
// from the carrier request (d106), which is how a resume knows what to name.
const resumeTestSession = "0123456789abcdef0123456789abcdef"

// probeTarget is a TCP echo target that reports how its client socket ended:
// io.EOF for the FIN of a clean close, an error for the reset an abort sends.
// The distinction is what d271 is about — a truncated stream must not be able
// to arrive as a clean end.
type probeTarget struct {
	port uint16
	end  chan error
}

func newProbeTarget(t *testing.T) *probeTarget {
	t.Helper()
	ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	p := &probeTarget{port: portOf(t, ln.Addr().String()), end: make(chan error, 1)}
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		buf := make([]byte, 4096)
		for {
			n, err := conn.Read(buf)
			if n > 0 {
				_, _ = conn.Write(buf[:n])
			}
			if err != nil {
				p.end <- err
				return
			}
		}
	}()
	return p
}

func (p *probeTarget) addr() string {
	return testTargetAlias + ":" + strconv.Itoa(int(p.port))
}

// dialExitCarrier opens one carrier to the exit and completes HELLO. resume
// selects the resume preamble: the same carrier request with the header that
// names the session it re-binds (d271).
func dialExitCarrier(t *testing.T, u *url.URL, resume bool) tunnelStream {
	t.Helper()
	hdr := make(http.Header)
	applyTestV5Headers(t, hdr)
	hdr.Set(sessionIDHeader, resumeTestSession)
	if resume {
		hdr.Set(resumeHeader, resumeTestSession)
	}
	s, err := dialTunnelWithHeaders(t, u, hdr)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	hello, err := encodeHello("resume-test")
	if err != nil {
		t.Fatal(err)
	}
	_ = s.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(s, frameHello, hello); err != nil {
		t.Fatalf("send HELLO: %v", err)
	}
	if typ, _, err := readSessionFrame(s); err != nil || typ != frameHelloOK {
		t.Fatalf("HELLO_OK: typ=%d err=%v", typ, err)
	}
	return s
}

// echoOnce sends one DATA frame and returns the echo, skipping the frames the
// session layer owns.
func echoOnce(t *testing.T, s tunnelStream, body string, recv *uint64) {
	t.Helper()
	_ = s.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(s, frameData, []byte(body)); err != nil {
		t.Fatalf("send DATA: %v", err)
	}
	for {
		typ, payload, err := readSessionFrame(s)
		if err != nil {
			t.Fatalf("read echo of %q: %v", body, err)
		}
		*recv += uint64(len(mustFrame(t, typ, payload)))
		switch typ {
		case frameData:
			if payload != body {
				t.Fatalf("echo = %q, want %q", payload, body)
			}
			return
		case framePing, framePong:
		default:
			t.Fatalf("unexpected frame %d while waiting for the echo of %q", typ, body)
		}
	}
}

// TestExitSessionResumesOnANewCarrier drives the exit through the break a real
// relay suffers: the carrier dies mid-session, a second carrier names the
// session, and the target's connection — one socket, opened before the break —
// keeps echoing afterwards.
func TestExitSessionResumesOnANewCarrier(t *testing.T) {
	target := newProbeTarget(t)
	s := newTunnelServer(t, true, egressConfig{
		AdditionalAllowedCidrs: []string{"127.0.0.0/8"},
		Ports:                  []uint16{target.port},
	})
	u := mustTunnelURL(t, newHTTPServer(t, s))

	first := dialExitCarrier(t, u, false)
	_ = first.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(first, frameConnect, []byte(target.addr())); err != nil {
		t.Fatalf("CONNECT: %v", err)
	}
	if typ, _, err := readSessionFrame(first); err != nil || typ != frameConnected {
		t.Fatalf("CONNECTED: typ=%d err=%v", typ, err)
	}
	var recv uint64
	echoOnce(t, first, "before-the-break", &recv)

	// The break. The exit holds the session: nothing is sent to the target and
	// nothing is logged as a close.
	_ = first.Close()

	second := dialExitCarrier(t, u, true)
	_ = second.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(second, frameResume, encodeOffset(recv)); err != nil {
		t.Fatalf("RESUME: %v", err)
	}
	typ, payload, err := readSessionFrame(second)
	if err != nil || typ != frameResumeOK {
		t.Fatalf("RESUME_OK: typ=%d err=%v", typ, err)
	}
	peer, err := decodeOffset([]byte(payload))
	if err != nil {
		t.Fatalf("RESUME_OK offset: %v", err)
	}
	if peer != uint64(len(mustFrame(t, frameData, "before-the-break"))) {
		t.Fatalf("the exit reported %d bytes received, want its one DATA frame", peer)
	}

	// Same target socket, new carrier.
	echoOnce(t, second, "after-the-resume", &recv)

	// A clean end is still a clean end: half-close makes the echo target see
	// EOF, and its FIN comes back as the session's CLOSE.
	_ = second.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(second, frameClose, nil); err != nil {
		t.Fatalf("CLOSE: %v", err)
	}
	for {
		typ, _, err := readSessionFrame(second)
		if err != nil {
			t.Fatalf("read the peer's CLOSE: %v", err)
		}
		if typ == frameClose {
			break
		}
		if typ != framePing && typ != framePong {
			t.Fatalf("unexpected frame %d after our CLOSE", typ)
		}
	}
	select {
	case err := <-target.end:
		if !errors.Is(err, io.EOF) {
			t.Fatalf("the target saw %v; a clean end must arrive as EOF, not a reset", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the target socket never closed after a clean session")
	}
}

// TestExitAbortResetsTheTargetSocket: an ABORT is not a truncated FIN. The
// target sees a reset, so neither application can mistake a broken session for
// a complete one (d271).
func TestExitAbortResetsTheTargetSocket(t *testing.T) {
	target := newProbeTarget(t)
	s := newTunnelServer(t, true, egressConfig{
		AdditionalAllowedCidrs: []string{"127.0.0.0/8"},
		Ports:                  []uint16{target.port},
	})
	u := mustTunnelURL(t, newHTTPServer(t, s))
	logBuf := captureLog(t)

	carrier := dialExitCarrier(t, u, false)
	_ = carrier.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(carrier, frameConnect, []byte(target.addr())); err != nil {
		t.Fatalf("CONNECT: %v", err)
	}
	if typ, _, err := readSessionFrame(carrier); err != nil || typ != frameConnected {
		t.Fatalf("CONNECTED: typ=%d err=%v", typ, err)
	}
	var recv uint64
	echoOnce(t, carrier, "half-a-message", &recv)

	if err := sendFrame(carrier, frameAbort, []byte{abortLocalError}); err != nil {
		t.Fatalf("ABORT: %v", err)
	}
	select {
	case err := <-target.end:
		if err == nil || errors.Is(err, io.EOF) {
			t.Fatalf("the target saw %v; an abort must arrive as a reset", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the target socket never closed after an abort")
	}

	// The session is gone, so the id it used cannot be resumed: the reason is
	// the vocabulary's, and the log names it without naming the session.
	waitForLog(t, logBuf, "event=close")
	if !strings.Contains(logBuf.String(), "outcome=peer-abort") {
		t.Fatalf("expected the abort outcome in the record:\n%s", logBuf.String())
	}
	if !strings.Contains(logBuf.String(), "abort=local-error") {
		t.Fatalf("expected the peer's abort reason on the close record:\n%s", logBuf.String())
	}
	resumed := dialExitCarrier(t, u, true)
	_ = resumed.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(resumed, frameResume, encodeOffset(0)); err != nil {
		t.Fatalf("RESUME: %v", err)
	}
	typ, payload, err := readSessionFrame(resumed)
	if err != nil || typ != frameResumeErr {
		t.Fatalf("expected RESUME_ERR for a session the exit no longer holds, got typ=%d err=%v", typ, err)
	}
	if len(payload) != 1 || payload[0] != resumeErrUnknown {
		t.Fatalf("RESUME_ERR payload = %v, want reason %d", []byte(payload), resumeErrUnknown)
	}
}

// TestExitRefusesAResumeForAnotherKeysSession: the session id travels in a
// carrier request, so it is not a credential. A resume must present the
// admission proof of the key that opened the session, or it binds nothing.
func TestExitRefusesAResumeForAnotherKeysSession(t *testing.T) {
	target := newProbeTarget(t)
	s := newTunnelServer(t, true, egressConfig{
		AdditionalAllowedCidrs: []string{"127.0.0.0/8"},
		Ports:                  []uint16{target.port},
	})
	u := mustTunnelURL(t, newHTTPServer(t, s))

	first := dialExitCarrier(t, u, false)
	_ = first.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(first, frameConnect, []byte(target.addr())); err != nil {
		t.Fatalf("CONNECT: %v", err)
	}
	if typ, _, err := readSessionFrame(first); err != nil || typ != frameConnected {
		t.Fatalf("CONNECTED: typ=%d err=%v", typ, err)
	}

	// The same session id under a certificate the exit did not admit the session for.
	admittingKeyID := keyIDForCert(testV5CertDER)
	rs := s.vpn.heldSession(resumeTestSession, "not-the-admitting-key")
	if rs != nil {
		t.Fatal("a session is reachable under a certificate that did not open it")
	}
	rs = s.vpn.heldSession(resumeTestSession, admittingKeyID)
	if rs == nil {
		t.Fatal("the session was not registered for the certificate that opened it")
	}
	_ = first.Close()
	// The pause holds the session open; closing the wrapper is what ends it, so
	// the registry cannot hand a dying session to a resume. runSession's defer
	// is what unregisters, so the entry goes away a moment after the close.
	if err := rs.Close(); err != nil {
		t.Fatalf("close the held session: %v", err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if s.vpn.heldSession(resumeTestSession, admittingKeyID) == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("a closed session stayed in the resume registry")
}

// TestStagedRotationCannotRebindAnotherCertificatesSession: d133 admits two
// certificates under one principal name so a peer can rotate without a cut.
// Both certs may open NEW sessions, but the old one must not re-bind a live
// session that the new one opened — the name alone is not the session's
// authentication (d104/d271).
func TestStagedRotationCannotRebindAnotherCertificatesSession(t *testing.T) {
	oldDir := t.TempDir()
	if _, _, _, err := keygen(oldDir, "staged_old", "ed25519", false); err != nil {
		t.Fatal(err)
	}
	oldDER, err := os.ReadFile(filepath.Join(oldDir, "prv", "staged_old"+keygenCertSuffix))
	if err != nil {
		t.Fatal(err)
	}
	oldPrivDER, err := os.ReadFile(filepath.Join(oldDir, "prv", "staged_old"+keygenPrivSuffix))
	if err != nil {
		t.Fatal(err)
	}
	oldPriv, err := parseHostKey(oldPrivDER)
	if err != nil {
		t.Fatal(err)
	}

	// Pin both certificates under the same principal the suite identity uses.
	first := fmt.Sprintf(`"name":%q,"public":%q`, testV5Principal, encodeCert(testV5CertDER))
	staged := fmt.Sprintf(`"name":%q,"public":%q`, testV5Principal, encodeCert(oldDER))
	writeTestRoleFile(t, "exit.json", fmt.Sprintf(`{"relays":[{%s},{%s}]}`, first, staged))
	target := newProbeTarget(t)
	s := &server{}
	enableTestTunnel(t, s)
	s.vpn.egress.ports[target.port] = true
	u := mustTunnelURL(t, newHTTPServer(t, s))

	// A session opened by the current certificate is registered under its key id.
	opened := dialExitCarrier(t, u, false)
	_ = opened.setReadDeadline(time.Now().Add(10 * time.Second))
	if err := sendFrame(opened, frameConnect, []byte(target.addr())); err != nil {
		t.Fatalf("CONNECT: %v", err)
	}
	if typ, _, err := readSessionFrame(opened); err != nil || typ != frameConnected {
		t.Fatalf("CONNECTED: typ=%d err=%v", typ, err)
	}
	newID := keyIDForCert(testV5CertDER)
	oldID := keyIDForCert(oldDER)
	if s.vpn.heldSession(resumeTestSession, newID) == nil {
		t.Fatal("the session was not registered under its certificate key id")
	}
	if s.vpn.heldSession(resumeTestSession, oldID) != nil {
		t.Fatal("the staged old certificate could reach the new certificate's session")
	}

	// Present the old certificate's proof on a resume carrier and confirm the
	// exit refuses the re-bind end to end, not just in the registry.
	hdr, nonce, err := channelRequestHeaders(oldPriv, testV5Principal, testV5Principal, oldDER)
	if err != nil {
		t.Fatal(err)
	}
	hdr.Set(sessionIDHeader, resumeTestSession)
	hdr.Set(resumeHeader, resumeTestSession)
	ws, err := wsDial(t.Context(), u, hdr, nil, false)
	if err != nil {
		t.Fatalf("resume wsDial: %v", err)
	}
	defer ws.Close()
	peerCert, err := parsePrincipalCertificate(testV5CertDER)
	if err != nil {
		t.Fatal(err)
	}
	exitTrust := admissionTrust{testV5Principal: pinCerts([]*x509.Certificate{peerCert})}
	if err := validateExitAdmission(ws.respHeader.Values(eKeyHeader), ws.respHeader.Values(eExitAuthHeader),
		exitTrust, testV5Principal, testV5Principal, nonce, newNonceRing(8)); err != nil {
		t.Fatalf("exit admission of a pinned staged certificate: %v", err)
	}
	local := tls.Certificate{Certificate: [][]byte{oldDER}, PrivateKey: oldPriv}
	conn, err := clientChannelHandshake(t.Context(), ws, local, []*x509.Certificate{peerCert})
	if err != nil {
		t.Fatalf("resume inner handshake: %v", err)
	}
	channel := newTLSTunnelStream(conn, ws)
	_ = channel.setReadDeadline(time.Now().Add(10 * time.Second))
	hello, err := encodeHello("staged-old")
	if err != nil {
		t.Fatal(err)
	}
	if err := sendFrame(channel, frameHello, hello); err != nil {
		t.Fatalf("resume HELLO: %v", err)
	}
	if typ, _, err := readSessionFrame(channel); err != nil || typ != frameHelloOK {
		t.Fatalf("resume HELLO_OK: typ=%d err=%v", typ, err)
	}
	if err := sendFrame(channel, frameResume, encodeOffset(0)); err != nil {
		t.Fatalf("resume RESUME: %v", err)
	}
	typ, payload, err := readSessionFrame(channel)
	if err != nil {
		t.Fatalf("resume RESUME_ERR: %v", err)
	}
	if typ != frameResumeErr || payload != string([]byte{resumeErrUnknown}) {
		t.Fatalf("resume answer = typ %d payload %v, want RESUME_ERR unknown", typ, []byte(payload))
	}
}
