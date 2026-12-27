// resume.go — the session-level reliability state that outlives a carrier
// (docs/d271).
//
// WHY this layer exists: a carrier break, a local error and an idle reap used
// to reach one stop() together, so the loss of the last mile ended the
// application's connection even when everything on both ends was still alive.
// What must NOT grow here is a second connection inside the tunnel: this is
// exactly ONE retransmitting layer per session, above the inner-TLS channel and
// below the session's frame stream — one state per session, not one per carrier
// and nothing per stream (d271's "one reliability state per session"). Sitting
// above the inner TLS is what makes a resume possible at all: each resume
// carrier handshakes its own inner TLS, so the replayed frames ride a fresh
// session and nothing below this layer survives a break.
//
// WHY the replay unit is a tunnel frame and not a byte range: a carrier is
// reliable while it lives, so a frame arrives whole or not at all, and the
// peer's received offset is always a frame boundary. Replay therefore carries
// no partial-frame case, and the checkpoint that trims the ring is one u64.
//
// The two nodes run the same type with one asymmetry: only the relay can
// redial (it is the side that dials), so a break there starts a reconnect loop
// while the exit waits for a resume carrier to arrive.
package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"
	"time"
)

// Provisional until a leg measures them (S1 owns the timing budget, d271):
// the exit holds a paused session a little longer than the relay keeps
// trying, so a slow resume reaches it before the pause expires.
const (
	resumePauseWindow = 45 * time.Second
	resumeRetryWindow = 30 * time.Second
	resumeRetryFirst  = 200 * time.Millisecond
	resumeRetryMax    = 2 * time.Second
)

// resumeRingBytes bounds what one session keeps for a replay, and the ack pair
// decides when the peer may drop it. A full ring blocks the writer, which is
// VPN-R18's backpressure rather than a third buffer: the local read stops and
// its own TCP window does the rest. The ack is timer-free on purpose — a
// counter and a small threshold bound both the overhead and the ring, where a
// delayed ack would need a goroutine or a ticker per session.
const (
	resumeRingBytes = 1 << 20
	resumeAckBytes  = 4 << 10
	resumeAckFrames = 8
)

var (
	// errResumeExpired ends a session whose carrier did not come back in time.
	errResumeExpired = errors.New("carrier lost: no resume within the window")
	// errResumeRefused ends a session the exit says it no longer holds; a
	// second attempt cannot help, so the relay stops retrying.
	errResumeRefused = errors.New("the exit refused the resume")
	// errSessionClosed is the wrapper's own teardown, not a carrier failure:
	// relay() sees it only after it asked for the close itself.
	errSessionClosed = errors.New("session closed")
	// errSessionBusy refuses a second carrier for a session that still has
	// one: a resume re-binds a paused session, never a live one.
	errSessionBusy = errors.New("session already has a carrier")
)

// carrierSide says which side of the tunnel this wrapper is on. It decides one
// thing: who chases the carrier after a break.
type carrierSide int

const (
	sideRelay carrierSide = iota // dials, so a break starts a reconnect loop
	sideExit                     // accepts, so a break waits for a resume carrier
)

func (r carrierSide) logName() string {
	if r == sideExit {
		return "estige"
	}
	return "vpn-relay"
}

// resumeStream is one session's carrier-independent state. It satisfies
// tunnelStream, so relay() pumps it exactly as it pumped the carrier.
type resumeStream struct {
	role    carrierSide
	id      string
	keyID   string // exit only: the certificate key id that admitted the session
	carrier string // the carrier the session opened on (d105's one value)

	mu   sync.Mutex
	cond *sync.Cond
	// cur is the live carrier; nil means paused (between a break and a resume).
	cur    tunnelStream
	closed bool
	err    error

	ring      replayRing
	sendOff   uint64 // bytes of this side's direction handed to the session
	flushOff  uint64 // ...of which written to the current carrier
	recvOff   uint64 // bytes of the peer's direction received
	peerOff   uint64 // the peer's newest checkpoint of this side's direction
	ackOff    uint64 // this side's newest checkpoint of the peer's direction
	ackFrames int    // frames received since that checkpoint

	readDeadline time.Time
	readBudget   time.Duration

	// relay role
	redial       func(recv uint64) (tunnelStream, uint64, error)
	cancel       context.CancelFunc
	reconnecting bool

	// pauseGen invalidates a pause timer whose session broke again since.
	pauseGen int64

	// wmu serializes every write to the current carrier: the flush, the
	// checkpoints, and a resume's first answer. Lock order is wmu then mu,
	// never the reverse.
	wmu sync.Mutex

	done      chan struct{}
	closeOnce sync.Once
}

// newResumeStreamExit wraps the exit's freshly established session stream.
func newResumeStreamExit(id, keyID string, s tunnelStream) *resumeStream {
	w := newResumeStream(sideExit, id, s)
	w.keyID = keyID
	return w
}

// newResumeStreamRelay wraps the relay's freshly established session stream.
// redial opens one new carrier for this session and runs the resume preamble
// on it, returning the stream and the offset the exit must be replayed from.
//
// The session outlives the dial that opened it but not the connection it
// serves, so the parent context reaches this constructor as a cancel func: a
// context belongs to the call that uses it, and redial closes over the bound
// one (logging and trace ids survive, the dial's own deadline does not).
func newResumeStreamRelay(id string, s tunnelStream, cancel context.CancelFunc, redial func(recv uint64) (tunnelStream, uint64, error)) *resumeStream {
	w := newResumeStream(sideRelay, id, s)
	w.cancel = cancel
	w.redial = redial
	return w
}

func newResumeStream(role carrierSide, id string, s tunnelStream) *resumeStream {
	w := &resumeStream{
		role: role, id: id, carrier: s.transport(),
		cur: s, done: make(chan struct{}),
	}
	w.cond = sync.NewCond(&w.mu)
	return w
}

func (w *resumeStream) sessionID() string { return w.id }
func (w *resumeStream) transport() string { return w.carrier }

// setReadDeadline applies the pump's read bound to whichever carrier is live
// and keeps the bound's duration, so a resume neither inherits an expired
// deadline nor silently removes the idle reap.
func (w *resumeStream) setReadDeadline(t time.Time) error {
	w.mu.Lock()
	w.readDeadline = t
	if !t.IsZero() {
		w.readBudget = time.Until(t)
	}
	c := w.cur
	w.mu.Unlock()
	if c == nil {
		return nil
	}
	return c.setReadDeadline(t)
}

// protocolViolation reaches the live carrier's in-band signal. A violation is
// the frame layer's finding, so it is forwarded rather than stored: there is
// nothing to resume from a peer that spoke the protocol wrong.
func (w *resumeStream) protocolViolation() {
	w.mu.Lock()
	c := w.cur
	w.mu.Unlock()
	if c != nil {
		c.protocolViolation()
	}
}

// readTunnelMsg is the peer direction's only reader (relay() runs one read
// loop), so it needs no read lock — only the carrier handover does.
func (w *resumeStream) readTunnelMsg() ([]byte, error) {
	for {
		c, err := w.waitCarrier()
		if err != nil {
			return nil, err
		}
		msg, err := c.readTunnelMsg()
		if err != nil {
			w.carrierLost(c, err)
			continue
		}
		if typ, _, payload, derr := decodeFrame(msg); derr == nil && typ == frameAck {
			// Checkpoints ride the session's carrier but not its byte stream
			// (they are not replayed), so they never reach relay().
			w.notePeerAck(payload)
			continue
		}
		w.mu.Lock()
		w.recvOff += uint64(len(msg))
		w.ackFrames++
		checkpoint := w.ackOff
		due := w.recvOff-checkpoint >= resumeAckBytes || w.ackFrames >= resumeAckFrames
		if due {
			w.ackOff, w.ackFrames = w.recvOff, 0
		}
		w.mu.Unlock()
		if due {
			// Best effort: a lost checkpoint only costs a bigger replay, and
			// skipping it must never stall the read loop behind a writer.
			w.tryCheckpoint(c, w.recvOff)
		}
		return msg, nil
	}
}

// writeTunnelMsg queues a frame and writes it, in ring order, before
// returning. A carrier failure mid-write pauses the session instead of
// returning the error: relay() must not learn about a break it can outlive.
func (w *resumeStream) writeTunnelMsg(msg []byte) error {
	if _, _, _, err := decodeFrame(msg); err != nil {
		return err
	}
	w.mu.Lock()
	for !w.closed && w.ring.bytes >= resumeRingBytes {
		w.cond.Wait()
	}
	if w.closed {
		err := w.err
		w.mu.Unlock()
		return err
	}
	// The frame is owned by the ring from here: sendFrame allocates per call
	// and nothing mutates a frame after handing it over.
	end := w.sendOff + uint64(len(msg))
	w.ring.push(msg, end)
	w.sendOff = end
	w.mu.Unlock()
	return w.flushTo(end)
}

// flushTo writes every ring frame not yet on the current carrier, in order,
// until the frame ending at end is out. Two writers may run it at once; the
// write lock and the shared flush offset make the second one a no-op, which is
// what keeps the ring's order and the peer's offset numbering identical.
func (w *resumeStream) flushTo(end uint64) error {
	for {
		c, err := w.waitCarrier()
		if err != nil {
			return err
		}
		w.wmu.Lock()
		w.mu.Lock()
		if w.closed {
			err := w.err
			w.mu.Unlock()
			w.wmu.Unlock()
			return err
		}
		if w.cur != c {
			// The carrier changed while this writer waited: the new one has
			// its own flush offset, so start over from it.
			w.mu.Unlock()
			w.wmu.Unlock()
			continue
		}
		off := w.flushOff
		frame, frameEnd, ok := w.ring.next(off)
		w.mu.Unlock()
		if off >= end || !ok {
			w.wmu.Unlock()
			return nil
		}
		werr := c.writeTunnelMsg(frame)
		if werr == nil {
			w.mu.Lock()
			w.flushOff = frameEnd
			w.mu.Unlock()
			w.wmu.Unlock()
			continue
		}
		w.wmu.Unlock()
		w.carrierLost(c, werr)
	}
}

// waitCarrier blocks until a carrier is live, or returns why the session is
// gone. Callers hold no lock, so a paused session parks a reader and its
// writers without blocking the resume that will wake them.
func (w *resumeStream) waitCarrier() (tunnelStream, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for !w.closed && w.cur == nil {
		w.cond.Wait()
	}
	if w.closed || w.cur == nil {
		return nil, w.err
	}
	return w.cur, nil
}

// tryCheckpoint sends one acknowledgement of the peer's direction, unless a
// write is in flight — a checkpoint is optional, a stalled read loop is not.
func (w *resumeStream) tryCheckpoint(c tunnelStream, off uint64) {
	if !w.wmu.TryLock() {
		return
	}
	defer w.wmu.Unlock()
	w.mu.Lock()
	live := w.cur == c
	w.mu.Unlock()
	if !live {
		return
	}
	msg, err := encodeFrame(frameAck, tunnelStreamV1, encodeOffset(off))
	if err != nil {
		return
	}
	_ = c.writeTunnelMsg(msg)
}

func (w *resumeStream) notePeerAck(payload []byte) {
	off, err := decodeOffset(payload)
	if err != nil {
		// A malformed checkpoint is dropped, not fatal: it can only make a
		// replay bigger, and the frame layer would have rejected it anyway.
		return
	}
	w.mu.Lock()
	if off > w.peerOff {
		w.peerOff = off
		w.ring.trim(off)
		w.cond.Broadcast() // a writer parked on a full ring has room now
	}
	w.mu.Unlock()
}

// carrierLost detaches a carrier and starts whatever brings the next one: a
// reconnect loop on the relay, a pause window on the exit. It is idempotent
// per carrier, so whichever direction notices the break first owns the
// handover.
func (w *resumeStream) carrierLost(c tunnelStream, cause error) {
	w.mu.Lock()
	if w.closed || w.cur != c {
		w.mu.Unlock()
		return
	}
	w.cur = nil
	w.mu.Unlock()
	_ = c.Close()
	w.cond.Broadcast()
	logLine(sevWarn, "[%s] tunnel session %s: carrier lost (%v); holding the session", w.role.logName(), w.id, cause)
	switch w.role {
	case sideRelay:
		w.startReconnect()
	default:
		w.armPause()
	}
}

// attach binds a resume carrier to the session. peerOff is how much of this
// side's direction the peer reported receiving, so the ring drops that prefix
// and the flush resumes from there: an out-of-date checkpoint can only make a
// replay redundant, never duplicate a frame.
func (w *resumeStream) attach(c tunnelStream, peerOff uint64) error {
	w.wmu.Lock()
	w.mu.Lock()
	if err := w.canTakeOverLocked(); err != nil {
		w.mu.Unlock()
		w.wmu.Unlock()
		return err
	}
	budget := w.takeOverLocked(c, peerOff)
	w.mu.Unlock()
	w.wmu.Unlock()
	w.finishAttach(c, budget)
	return nil
}

// canTakeOverLocked reports why this session cannot bind a carrier at all. The
// caller holds wmu and mu, in that order, so the answer is still true when the
// caller acts on it.
func (w *resumeStream) canTakeOverLocked() error {
	if w.closed {
		return w.err
	}
	if w.cur != nil {
		return errSessionBusy
	}
	return nil
}

// takeOverLocked rewinds the ring to what the peer actually received and binds
// c. The caller holds wmu and mu and has already checked canTakeOverLocked.
// It returns the read budget the carrier's deadline needs.
func (w *resumeStream) takeOverLocked(c tunnelStream, peerOff uint64) time.Duration {
	if peerOff > w.peerOff {
		w.peerOff = peerOff
	}
	w.ring.trim(w.peerOff)
	w.flushOff = w.ring.base
	w.cur = c
	return w.readBudget
}

// finishAttach arms the new carrier's deadline, wakes the parked reader and
// restarts a replay that no writer would ask for: every writer may be parked on
// a full ring instead.
func (w *resumeStream) finishAttach(c tunnelStream, budget time.Duration) {
	switch {
	case budget > 0:
		_ = c.setReadDeadline(time.Now().Add(budget))
	default:
		_ = c.setReadDeadline(time.Time{})
	}
	w.cond.Broadcast()
	w.mu.Lock()
	pending := w.sendOff
	w.mu.Unlock()
	go func() { _ = w.flushTo(pending) }()
}

// attachResume is the exit's half of the resume handshake: answer with the
// offset the relay must replay from, then take the carrier over.
//
// The answer is a promise the exit cannot take back — the relay reads one frame
// and replays onto this carrier — so it is written inside the same critical
// section that decides the takeover. Deciding first and writing afterwards also
// looks correct, and is not: between them a pause can expire or a racing resume
// can win, and the exit then owes the peer RESUME_ERR on a carrier it already
// told to go ahead (d271).
func (w *resumeStream) attachResume(c tunnelStream, peerOff uint64) error {
	w.wmu.Lock()
	w.mu.Lock()
	if err := w.canTakeOverLocked(); err != nil {
		w.mu.Unlock()
		w.wmu.Unlock()
		return err
	}
	ok, err := encodeFrame(frameResumeOK, tunnelStreamV1, encodeOffset(w.recvOff))
	if err == nil {
		err = c.writeTunnelMsg(ok)
	}
	if err != nil {
		w.mu.Unlock()
		w.wmu.Unlock()
		return err
	}
	budget := w.takeOverLocked(c, peerOff)
	w.mu.Unlock()
	w.wmu.Unlock()
	w.finishAttach(c, budget)
	return nil
}

// startReconnect keeps one reconnect loop per pause: both directions can see
// the same break, and two loops would race the exit's session registry.
func (w *resumeStream) startReconnect() {
	w.mu.Lock()
	if w.reconnecting || w.closed {
		w.mu.Unlock()
		return
	}
	w.reconnecting = true
	w.mu.Unlock()
	go w.reconnect()
}

// reconnect redials the ladder on a backoff until the exit takes a resume or
// the window closes. The pause is logged once, when the carrier is lost; retries
// are silent so a long outage does not become a log flood (d271).
func (w *resumeStream) reconnect() {
	deadline := time.Now().Add(resumeRetryWindow)
	backoff := resumeRetryFirst
	for {
		if !w.sleep(backoff) {
			return
		}
		backoff = min(backoff*2, resumeRetryMax)
		w.mu.Lock()
		recv := w.recvOff
		w.mu.Unlock()
		s, peerOff, err := w.redial(recv)
		if err == nil {
			if aerr := w.attach(s, peerOff); aerr == nil {
				w.settle()
				logLine(sevInfo, "[%s] tunnel session %s resumed on %s", w.role.logName(), w.id, s.transport())
				return
			}
			_ = s.Close()
		} else if errors.Is(err, errResumeRefused) || errors.Is(err, errSessionClosed) {
			w.settle()
			w.fail(errResumeRefused)
			return
		}
		if time.Now().After(deadline) {
			w.settle()
			w.fail(errResumeExpired)
			return
		}
	}
}

func (w *resumeStream) settle() {
	w.mu.Lock()
	w.reconnecting = false
	w.mu.Unlock()
}

// sleep waits out one backoff, or reports that the session ended first.
func (w *resumeStream) sleep(d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-w.done:
		return false
	}
}

// armPause starts the exit's window for a resume carrier to arrive. A session
// that breaks again gets a fresh generation, so an older timer cannot expire
// the newer pause early.
func (w *resumeStream) armPause() {
	w.mu.Lock()
	if w.closed || w.cur != nil {
		w.mu.Unlock()
		return
	}
	w.pauseGen++
	gen := w.pauseGen
	w.mu.Unlock()
	time.AfterFunc(resumePauseWindow, func() {
		w.mu.Lock()
		expired := !w.closed && w.cur == nil && w.pauseGen == gen
		w.mu.Unlock()
		if expired {
			w.fail(errResumeExpired)
		}
	})
}

// fail ends the session with a reason; blocked readers and writers return it.
func (w *resumeStream) fail(err error) {
	w.mu.Lock()
	if w.err == nil {
		w.err = err
	}
	w.mu.Unlock()
	_ = w.Close()
}

// Close ends the session. It is the one event every path agrees on — relay()'s
// stop(), the forward branch's deferred Close, a carrier handover that gave up
// — so terminal frames queued before it are already on the carrier: writes are
// synchronous up to this point.
func (w *resumeStream) Close() error {
	w.closeOnce.Do(func() {
		w.mu.Lock()
		w.closed = true
		if w.err == nil {
			w.err = errSessionClosed
		}
		c := w.cur
		w.cur = nil
		w.mu.Unlock()
		if w.cancel != nil {
			w.cancel()
		}
		close(w.done)
		w.cond.Broadcast()
		if c != nil {
			_ = c.Close()
		}
	})
	return nil
}

// doneCh is what a resume carrier's handler parks on: the carrier's response
// must outlive the session it resumed.
func (w *resumeStream) doneCh() <-chan struct{} { return w.done }

// sendAbortNow puts a terminal frame on the live carrier without joining the
// replay ring: the ring's turn may never come (a paused session) and the frame
// has nothing behind it to preserve the order of.
func (w *resumeStream) sendAbortNow(msg []byte) {
	w.mu.Lock()
	c := w.cur
	w.mu.Unlock()
	if c == nil {
		return
	}
	// Wait for the in-flight frame instead of dropping the ABORT on TryLock
	// contention: a checkpoint or keepalive holding wmu for a few bytes must
	// not turn a terminal abort into a bare carrier EOF that makes the peer
	// hold the session for its pause window. Carrier writes are deadline-bounded.
	w.wmu.Lock()
	defer w.wmu.Unlock()
	w.mu.Lock()
	live := !w.closed && w.cur == c
	w.mu.Unlock()
	if !live {
		return
	}
	_ = c.writeTunnelMsg(msg)
}

// replayRing holds the frames the peer has not acknowledged, oldest first, and
// the offset of the first one still held.
type replayRing struct {
	frames []replayFrame
	base   uint64
	bytes  int
}

type replayFrame struct {
	msg []byte
	end uint64 // session offset just past this frame
}

func (r *replayRing) push(msg []byte, end uint64) {
	if len(r.frames) == 0 {
		r.base = end - uint64(len(msg))
	}
	r.frames = append(r.frames, replayFrame{msg: msg, end: end})
	r.bytes += len(msg)
}

// trim drops the prefix the peer has acknowledged. The compaction keeps a ring
// that once held a burst from pinning that burst's backing array for the rest
// of the session.
func (r *replayRing) trim(off uint64) {
	drop := 0
	for drop < len(r.frames) && r.frames[drop].end <= off {
		r.bytes -= len(r.frames[drop].msg)
		drop++
	}
	if drop == 0 {
		return
	}
	r.base = r.frames[drop-1].end
	r.frames = r.frames[drop:]
	if cap(r.frames) > 64 && len(r.frames)*4 < cap(r.frames) {
		r.frames = append(make([]replayFrame, 0, len(r.frames)), r.frames...)
	}
}

// next returns the first frame ending past off, which is the frame the peer's
// offset starts inside.
func (r *replayRing) next(off uint64) ([]byte, uint64, bool) {
	for i := range r.frames {
		if r.frames[i].end > off {
			return r.frames[i].msg, r.frames[i].end, true
		}
	}
	return nil, 0, false
}

// encodeOffset/decodeOffset are the resume vocabulary's one payload shape: a
// session byte offset, big-endian like every other number on this wire.
func encodeOffset(v uint64) []byte {
	b := make([]byte, 8)
	binary.BigEndian.PutUint64(b, v)
	return b
}

func decodeOffset(payload []byte) (uint64, error) {
	if len(payload) != 8 {
		return 0, fmt.Errorf("%w: offset payload is %d bytes, want 8", errProtocol, len(payload))
	}
	return binary.BigEndian.Uint64(payload), nil
}
