// relay.go — the bidirectional byte pump behind one established tunnel
// session (docs/d073 §5.2: VPN-R16 half-close, VPN-R18 backpressure,
// VPN-R14 keepalive).
//
// The SAME function runs on both nodes (docs/d088): on the exit node
// `local` is the target connection, on the relay node it is the
// application's connection. The frame protocol is direction-symmetric, so
// one relay means one place where half-close, keepalive, idle reaping, and
// the no-unbounded-buffering rule live — and neither node can grow a subtly
// different copy of them.
//
// Backpressure (VPN-R18) falls out of the shape: each direction reads at
// most one frame-worth of bytes before writing it, so a stalled peer stops
// the reader instead of filling a queue. The only timers are the
// keepalive ping and the idle reap — both provisional constants until spike
// S1 measures what the Funnel ingress actually reaps (VPN-R14).
package main

import (
	"crypto/tls"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

// Provisional until S1 (d073 §13) measures the real Funnel reap budget:
// pings every 30s keep a quiet tunnel visibly alive; a tunnel silent for
// 90s (no DATA, PING, or PONG either direction) is reaped as idle.
//
// tunnelKeepaliveInterval is a var, not a const: the write bound it arms is
// only observable inside one interval, so the tests that pin that behavior
// shrink it instead of parking a suite on a 30s wall clock.
var tunnelKeepaliveInterval = 30 * time.Second

const tunnelIdleTimeout = 90 * time.Second

// tunnelTLSConfig is the one TLS shape for every relay→edge leg: TLS 1.3 only,
// the URL's host verified by the library, and no silent downgrade. skipVerify
// is docs/d171's argv-gated posture, never a default.
func tunnelTLSConfig(serverName string, nextProtos []string, skipVerify bool) *tls.Config {
	return &tls.Config{
		MinVersion:         tls.VersionTLS13,
		ServerName:         serverName,
		NextProtos:         nextProtos,
		InsecureSkipVerify: skipVerify, //nolint:gosec // explicit, argv-gated, documented exposure (d171)
	}
}

// Relay lifecycle outcomes: the payload-free verdict the connection log
// records (VPN-R19). Values are stable vocabulary, not free text.
const (
	outcomeClosed         = "closed"       // both half-closes crossed cleanly
	outcomeIdleTimeout    = "idle-timeout" // nothing readable for tunnelIdleTimeout
	outcomePeerDisconnect = "peer-disconnected"
	outcomeLocalError     = "local-error" // the local/target socket broke
	outcomeProtocolError  = "protocol-error"
	// outcomePeerAbort is the peer naming a failure instead of half-closing:
	// the session ended abnormally and so does the local socket (d271).
	outcomePeerAbort = "peer-abort"
	// outcomeCarrierLost is a carrier that never came back: the session's own
	// reliability layer gave up, which is not a peer that vanished.
	outcomeCarrierLost = "carrier-lost"
)

// relayStats is exactly the metadata VPN-R19 allows: byte counts by
// direction and an outcome — never payload, never timing per-frame. abort
// carries the peer's ABORT reason name, which is vocabulary (one byte on the
// wire), not payload.
type relayStats struct {
	sent     int64 // local → tunnel (exit-node view: bytes received from the relay node)
	received int64 // tunnel → local (exit-node view: bytes sent to the relay node)
	outcome  string
	abort    string
}

// closeWriter is the half-close half of VPN-R18's requirement: an HTTP
// client that finished its request body must still read the response, so
// shutting the write direction cannot tear the read direction down.
type closeWriter interface {
	CloseWrite() error
}

// relayMeter is the live half of a session's byte counters (docs/d106's
// snapshot surface): relay() owns the totals, a meter lets the status surface
// read them while the pump is still running. nil is the no-op meter.
type relayMeter interface {
	addUp(int64)
	addDown(int64)
}

// swappedMeter is the exit node's adapter: the pump's directions are named
// from whoever holds the local socket, and the exit's local socket is the
// target, so its "up" is the record's down (docs/d106's viewpoint finding).
type swappedMeter struct{ m relayMeter }

func (s swappedMeter) addUp(n int64)   { s.m.addDown(n) }
func (s swappedMeter) addDown(n int64) { s.m.addUp(n) }

// relay runs until both directions have half-closed (outcome "closed"),
// one side fails, or the idle timer reaps the session. It closes both
// `ws` and `local` before returning — callers own no cleanup.
func relay(s tunnelStream, local net.Conn, meter relayMeter) (relayStats, error) {
	var (
		stats    relayStats
		mu       sync.Mutex // first outcome wins; also carries its error
		errFinal error
	)
	setOutcome := func(outcome string, err error) {
		mu.Lock()
		if stats.outcome == "" {
			stats.outcome, errFinal = outcome, err
		}
		mu.Unlock()
	}

	var (
		localEOF   atomic.Bool // this side sent CLOSE (half-close of local→tunnel)
		peerClosed atomic.Bool // peer sent CLOSE (half-close of tunnel→local)
	)
	done := make(chan struct{})
	var stopOnce sync.Once
	// stop ends both sockets the way the session ended. A clean end closes the
	// local socket plainly; every other outcome resets it, because a truncated
	// stream that reads as a clean EOF is the failure d271 exists to remove.
	stop := func() {
		stopOnce.Do(func() {
			close(done)
			_ = s.Close()
			mu.Lock()
			clean := stats.outcome == outcomeClosed || stats.outcome == ""
			mu.Unlock()
			if clean {
				_ = local.Close()
				return
			}
			abortLocal(local)
		})
	}
	bothClosed := func() {
		if localEOF.Load() && peerClosed.Load() {
			setOutcome(outcomeClosed, nil)
			stop()
		}
	}
	aborted := func() bool {
		select {
		case <-done:
			return true
		default:
			return false
		}
	}

	var wg sync.WaitGroup

	// tunnel → local: decode frames, write bytes, honor the peer's
	// half-close, answer protocol pings, enforce the idle reap.
	wg.Go(func() {
		for {
			_ = s.setReadDeadline(time.Now().Add(tunnelIdleTimeout))
			msg, err := s.readTunnelMsg()
			if err != nil {
				switch {
				case aborted():
					return // stop() already chose the outcome
				case isTimeout(err):
					setOutcome(outcomeIdleTimeout, err)
					// The peer is still reachable, so it must learn why this
					// session is ending rather than see a bare close.
					sendAbort(s, abortIdle)
				default:
					setOutcome(streamEndOutcome(err), err)
				}
				stop()
				return
			}
			typ, _, payload, err := decodeFrame(msg)
			if err != nil {
				s.protocolViolation()
				setOutcome(outcomeProtocolError, err)
				stop()
				return
			}
			switch typ {
			case frameData:
				n, err := writeAll(local, payload)
				stats.received += int64(n)
				if meter != nil {
					meter.addDown(int64(n))
				}
				if err != nil {
					setOutcome(outcomeLocalError, err)
					sendAbort(s, abortLocalError)
					stop()
					return
				}
			case frameClose:
				// Peer will send nothing more; drain still works: the
				// remaining tunnel→local direction stays open. The flag
				// precedes the FIN so a local reset answering that FIN is
				// read as the completed exchange it is.
				peerClosed.Store(true)
				halfCloseWrite(local)
				bothClosed()
			case framePing:
				if err := sendFrame(s, framePong, payload); err != nil {
					setOutcome(outcomePeerDisconnect, err)
					stop()
					return
				}
			case framePong:
				// Activity evidence only; the read deadline above already
				// consumed it.
			case frameAbort:
				// Terminal and abnormal: the peer names the failure and stops,
				// so nothing more is replayed and the local socket is reset
				// rather than half-closed (d271).
				if len(payload) == 1 {
					stats.abort = abortReasonName(payload[0])
				}
				setOutcome(outcomePeerAbort, errors.New("peer aborted the session"))
				stop()
				return
			default:
				// HELLO/CONNECT/CONNECTED/CONNECT_ERR belong to the session
				// preamble (see tunnelserver.go / relaynode.go), and ACK/RESUME
				// to the session layer above this pump; a control frame from
				// the wrong phase is a protocol error.
				s.protocolViolation()
				setOutcome(outcomeProtocolError, errors.New("session control frame during relay"))
				stop()
				return
			}
			bothClosed()
		}
	})

	// local → tunnel: read at most one frame's worth, send it, repeat
	// (bounded in-flight bytes — VPN-R18).
	wg.Go(func() {
		buf := make([]byte, maxFramePayload)
		for {
			n, err := local.Read(buf)
			if n > 0 {
				if werr := sendFrame(s, frameData, buf[:n]); werr != nil {
					if !aborted() {
						setOutcome(streamEndOutcome(werr), werr)
						stop()
					}
					return
				}
				stats.sent += int64(n)
				if meter != nil {
					meter.addUp(int64(n))
				}
			}
			if err != nil {
				if aborted() {
					return
				}
				if errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
					// Clean end of our direction: half-close, keep reading
					// the other direction (VPN-R18's request-body-done,
					// response-still-coming case).
					_ = sendFrame(s, frameClose, nil)
					localEOF.Store(true)
					bothClosed()
					return
				}
				// The peer half-closes only after sending every byte of its
				// direction, so a local error arriving afterwards is the client
				// ending a completed exchange, not the truncated stream the abort
				// vocabulary exists to mark (d271). A pooled TLS client destroys
				// a socket whose peer closed first while the close_notify is still
				// unread, and the kernel turns that close into a reset; calling it
				// local-error made every completed CONNECT log as a peer abort.
				if peerClosed.Load() {
					_ = sendFrame(s, frameClose, nil)
					localEOF.Store(true)
					bothClosed()
					return
				}
				setOutcome(outcomeLocalError, err)
				sendAbort(s, abortLocalError)
				stop()
				return
			}
		}
	})

	// Keepalive pings are protocol frames, not WebSocket-level pings: they
	// must be visible to OUR peer's idle timer on both ends (VPN-R14).
	wg.Go(func() {
		ticker := time.NewTicker(tunnelKeepaliveInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if err := sendFrame(s, framePing, nil); err != nil {
					if !aborted() {
						setOutcome(streamEndOutcome(err), err)
						stop()
					}
					return
				}
			}
		}
	})

	wg.Wait()
	mu.Lock()
	defer mu.Unlock()
	if stats.outcome == "" {
		// Unreachable in practice (every exit path sets one), but an
		// unset outcome would log as empty — say "closed" rather than lie.
		stats.outcome = outcomeClosed
	}
	return stats, errFinal
}

// streamEndOutcome maps a session-layer terminal error to the lifecycle token
// both the read and write paths record: a resume that never came back is not
// a peer that vanished.
func streamEndOutcome(err error) string {
	switch {
	case errors.Is(err, errResumeExpired), errors.Is(err, errResumeRefused):
		return outcomeCarrierLost
	case errors.Is(err, errWSClosed), errors.Is(err, io.EOF), errors.Is(err, net.ErrClosed):
		return outcomePeerDisconnect
	default:
		return outcomeProtocolError
	}
}

// sendFrame encodes and writes one protocol frame on any carrier: the
// frame bytes are identical, the carrier decides how they are delimited —
// one WebSocket binary message (d073 §5.1) or a length-prefixed span of an
// HTTP body (docs/d077 §5).
func sendFrame(s tunnelStream, typ byte, payload []byte) error {
	msg, err := encodeFrame(typ, tunnelStreamV1, payload)
	if err != nil {
		return err
	}
	return s.writeTunnelMsg(msg)
}

// halfCloseWrite shuts the local socket's send direction so the local peer
// observes EOF while the read direction keeps flowing. Every local conn in
// this module is TCP (hijacked or dialed), which has CloseWrite; the
// fallback exists so a non-TCP test conn degrades to a full close instead
// of panicking — TCP never takes it.
func halfCloseWrite(local net.Conn) {
	if cw, ok := local.(closeWriter); ok {
		_ = cw.CloseWrite()
		return
	}
	_ = local.Close()
}

// lingerSetter is the socket half of the abort vocabulary: without it a Close
// with nothing queued sends a FIN, which is exactly how a broken session used
// to read as a clean end (d271).
type lingerSetter interface {
	SetLinger(int) error
}

// abortLocal ends the local socket the way the session ended. The reset is
// the honest signal for a truncated stream: a peer reading a FIN would treat
// the missing bytes as the end of the message.
func abortLocal(conn net.Conn) {
	if l, ok := conn.(lingerSetter); ok {
		_ = l.SetLinger(0)
	}
	_ = conn.Close()
}

// abortSender is a stream that can put a terminal frame on the live carrier
// without waiting for a paused session to resume: an abort that cannot leave
// now is worth nothing, and the caller closes the stream right after.
type abortSender interface {
	sendAbortNow(msg []byte)
}

// sendAbort delivers the session's terminal frame. It is best effort by
// design — a dead carrier cannot carry the reason, and the exit's pause window
// is what ends that session.
func sendAbort(s tunnelStream, reason byte) {
	msg, err := encodeFrame(frameAbort, tunnelStreamV1, []byte{reason})
	if err != nil {
		return
	}
	if a, ok := s.(abortSender); ok {
		a.sendAbortNow(msg)
		return
	}
	_ = s.writeTunnelMsg(msg)
}

// abortReasonName is the log's rendering of the one-byte reason; the wire
// carries the byte only (VPN-R19: vocabulary, not free text).
func abortReasonName(reason byte) string {
	switch reason {
	case abortLocalError:
		return "local-error"
	case abortIdle:
		return "idle"
	default:
		return "unknown"
	}
}

// resumeErrName renders a RESUME_ERR payload for the log. It accepts the
// payload rather than a byte so a malformed refusal cannot panic the exit.
func resumeErrName(payload []byte) string {
	if len(payload) != 1 {
		return "malformed"
	}
	switch payload[0] {
	case resumeErrUnknown:
		return "unknown-session"
	case resumeErrBusy:
		return "session-busy"
	default:
		return "unknown"
	}
}

// writeAll loops past partial writes (net.Conn.Write is allowed to write
// fewer bytes without error).
func writeAll(w io.Writer, b []byte) (int, error) {
	total := 0
	for len(b) > 0 {
		n, err := w.Write(b)
		total += n
		if err != nil {
			return total, err
		}
		b = b[n:]
	}
	return total, nil
}

// isTimeout reports a net timeout (the idle-reap signature) without
// string-matching.
func isTimeout(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}
