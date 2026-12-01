// tunnelproto.go — the tunnel's application-layer protocol (carriers)
// (docs/d073 §5.2: VPN-R15..R19, VPN-R39).
//
// The transport under this protocol is one WebSocket per CONNECT (VPN-R17),
// but the protocol itself deliberately does not lean on WebSocket framing for
// its shape: every tunnel frame is length-prefixed and self-delimiting, so
// the codec reads as a byte-stream protocol and survives a future transport
// change (and makes the mux a field addition, not a redesign — the stream id
// is reserved from version 1 exactly so VPN-R17's v3 mux is additive).
// Each mode adapts its carrier to the tunnelStream interface below: one
// frame rides in one WebSocket binary message (websocket), or is delimited by
// its own length prefix inside an HTTP body (h2-post-unbounded — docs/d077 §5).
//
// Authentication does NOT appear here (VPN-R12): credentials ride the
// WebSocket handshake header, so by the time a HELLO is decoded the peer is
// already the operator. The client label in HELLO is non-secret identity for
// the connection log (VPN-R19), not a credential.
package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"time"
)

// Tunnel protocol version and HELLO magic (VPN-R15: "a fixed magic/version
// in the opening HELLO"). The magic never changes; the version does.
//
// Version 2 is d271's carrier-lifetime vocabulary: a session survives the loss
// of its carrier, so the protocol needs a resume preamble, a checkpoint, and a
// terminal abort. Both nodes ship from one package (d120), so the bump costs no
// deployment: a v1 peer is refused at HELLO exactly as a wrong version always
// was.
const (
	tunnelVersion  = 2
	tunnelMagic    = "lrpx"
	tunnelLabelMax = 64
)

// Frame types (VPN-R16's required control set, plus the data frame).
// Every version uses stream id 0 for every frame; the field exists (and is
// validated) so the v3 stream mux needs no version bump (VPN-R17).
//
// ACK and RESUME are session-layer frames (resume.go): they are consumed there
// and never reach relay(), which is why relay()'s phase rules reject them.
const (
	frameHello      byte = 1
	frameHelloOK    byte = 2
	frameConnect    byte = 3
	frameConnected  byte = 4
	frameConnectErr byte = 5
	frameClose      byte = 6 // half-close of the sender's direction
	framePing       byte = 7
	framePong       byte = 8
	frameData       byte = 9
	// frameAbort is terminal and carries its reason: the session ended
	// abnormally, and the peer must end its application socket the same way
	// rather than let a truncated stream read as a clean one (d271).
	frameAbort byte = 10
	// frameAck is one checkpoint: u64 bytes of the sender's direction the
	// sending side has received. It never reaches the application's byte
	// stream, so it is not part of the replay numbering.
	frameAck byte = 11
	// frameResume re-binds an existing session to a new carrier, carrying the
	// sender's received offset so the peer knows where to resume replay.
	frameResume byte = 12
	// frameResumeOK answers RESUME with the answering side's received offset.
	frameResumeOK byte = 13
	// frameResumeErr refuses a resume; the session is gone and the peer must
	// stop retrying.
	frameResumeErr byte   = 14
	tunnelStreamV1 uint16 = 0
)

// ABORT reasons: the terminal vocabulary d271 splits a clean end from a
// failure with. One byte on the wire (the log carries the name), so a reason
// never needs a text channel of its own.
//
// There is no "carrier lost" reason, and its absence is the design: the one
// case that would send it — a resume that never arrives — is exactly the case
// with no carrier to speak on (d271).
const (
	abortLocalError byte = 1 // a local application or target socket broke
	abortIdle       byte = 2 // the idle reap ended the session
)

// RESUME_ERR reasons: why a resume carrier re-bound nothing. The relay turns
// every one of them into "stop retrying": none is worth a second attempt, and
// the exit has already decided the session's fate.
//
// There is no "this carrier cannot resume" token because the relay is the side
// that knows it: the ladder it walks (relaynode.go) offers only carriers with a
// resume form, so an exit is never asked the question (d271).
const (
	resumeErrUnknown byte = 1 // no such session: closed, expired, or never ours
	resumeErrBusy    byte = 2 // the session is live on another carrier already
)

// resumeHeader marks a carrier as a resume for the session it names (d271).
// The session id is its value, which is also the correlation id the carrier
// request already carries: the discriminator keeps the exit from having to
// sniff a resume preamble out of the first bytes under its inner TLS.
const resumeHeader = "X-Estige-Resume"

// Frame payload cap: bounds per-frame allocation (VPN-R39) while staying far
// above a TLS record (16 KiB) so the relay never fragments ordinary traffic.
const maxFramePayload = 64 << 10

// frameHeaderLen is the fixed prefix: u32 payload length, u16 stream id,
// u8 type, u8 reserved flags.
const frameHeaderLen = 8

// CONNECT_ERR reasons: a small, stable vocabulary so the relay node (and
// the connection log) can distinguish policy outcomes from transport
// outcomes without the exit node leaking resolver or host internals.
const (
	errReasonTargetIP   = "target-ip-literal" // VPN-R22: resolution stays exit-node-side
	errReasonBogon      = "target-bogon"      // d163: a guaranteed-refused name or address
	errReasonPortDenied = "port-denied"       // VPN-R37
	errReasonDenied     = "egress-denied"     // VPN-R35/36
	errReasonResolve    = "resolve-failed"
	errReasonDial       = "dial-failed"
	errReasonInvalid    = "invalid-target"
)

// errProtocol marks a peer that spoke the protocol wrong; callers tear the
// tunnel down (there is no in-protocol recovery — one stream, one life).
var errProtocol = errors.New("tunnel protocol error")

// tunnelStream is one session's transport carrier (docs/d077 §5): the
// WebSocket message pipe of websocket today, the HTTP request/response bodies
// of h2-post-unbounded. Every phase — HELLO, CONNECT, the relay — speaks only this, so
// a new mode is an implementation and zero session logic. readTunnelMsg and
// writeTunnelMsg each carry exactly ONE complete encoded frame; the frame
// layer decides nothing about message boundaries, so a carrier without them
// (a plain body) delimits with the length prefix instead.
type tunnelStream interface {
	readTunnelMsg() ([]byte, error)
	writeTunnelMsg(msg []byte) error
	// setReadDeadline bounds the next read; the zero time clears it
	// (VPN-R39/R14: the handshake bounds it, the relay owns it after).
	setReadDeadline(t time.Time) error
	// protocolViolation aborts the session with the carrier's in-band
	// signal, if it has one (a WebSocket close frame does; a body does not).
	protocolViolation()
	// transport names the carrier for the lifecycle log — h2 | wss | post
	// (docs/d077 §4).
	transport() string
	// sessionID is the correlation id docs/d106 puts on open and close. Mode
	// E's trace-id is the same value; the other carriers carry it in the
	// request header.
	sessionID() string
	io.Closer
}

// readFrameFromStream reads one length-prefixed frame off a carrier that has
// no message boundary of its own (docs/d077 §5): the header declares the
// payload, so ReadFull returns exactly one frame. The declared length is
// checked against the cap BEFORE the allocation (VPN-R39).
func readFrameFromStream(r io.Reader) ([]byte, error) {
	var hdr [frameHeaderLen]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(hdr[0:4])
	if n > maxFramePayload {
		return nil, fmt.Errorf("%w: declared payload %d exceeds %d", errProtocol, n, maxFramePayload)
	}
	msg := make([]byte, frameHeaderLen+int(n))
	copy(msg, hdr[:])
	if _, err := io.ReadFull(r, msg[frameHeaderLen:]); err != nil {
		return nil, err
	}
	return msg, nil
}

// encodeFrame renders one frame: fixed header + payload.
//
// parameter so the v3 mux is a caller change, not a codec rewrite (VPN-R17).
//
//nolint:unparam // stream is the reserved v1 stream id (always 0); it stays a
func encodeFrame(typ byte, stream uint16, payload []byte) ([]byte, error) {
	if len(payload) > maxFramePayload {
		return nil, fmt.Errorf("%w: frame payload %d exceeds %d", errProtocol, len(payload), maxFramePayload)
	}
	buf := make([]byte, frameHeaderLen+len(payload))
	binary.BigEndian.PutUint32(buf[0:4], uint32(len(payload)))
	binary.BigEndian.PutUint16(buf[4:6], stream)
	buf[6] = typ
	// buf[7] stays zero: flags are reserved by version 1 (VPN-R15). A peer
	// must not set them before a version defines them — checked on decode.
	copy(buf[frameHeaderLen:], payload)
	return buf, nil
}

// decodeFrame parses a complete frame and validates the contract every
// version shares: declared length matches the bytes, payload is within the
// cap, flags are zero, the type is one this version defines, and the stream id
// is the unmuxed 0 (VPN-R17 — anything else is a v3 frame arriving early).
func decodeFrame(msg []byte) (typ byte, stream uint16, payload []byte, err error) {
	if len(msg) < frameHeaderLen {
		return 0, 0, nil, fmt.Errorf("%w: short frame (%d bytes)", errProtocol, len(msg))
	}
	n := binary.BigEndian.Uint32(msg[0:4])
	if n > maxFramePayload {
		return 0, 0, nil, fmt.Errorf("%w: declared payload %d exceeds %d", errProtocol, n, maxFramePayload)
	}
	if int(n) != len(msg)-frameHeaderLen {
		return 0, 0, nil, fmt.Errorf("%w: length %d does not match %d payload bytes", errProtocol, n, len(msg)-frameHeaderLen)
	}
	stream = binary.BigEndian.Uint16(msg[4:6])
	if stream != tunnelStreamV1 {
		return 0, 0, nil, fmt.Errorf("%w: stream id %d in version 1 (unmuxed, VPN-R17)", errProtocol, stream)
	}
	typ = msg[6]
	if msg[7] != 0 {
		return 0, 0, nil, fmt.Errorf("%w: reserved flags set", errProtocol)
	}
	if !definedFrameType(typ) {
		return 0, 0, nil, fmt.Errorf("%w: unknown frame type %d", errProtocol, typ)
	}
	return typ, stream, msg[frameHeaderLen:], nil
}

func definedFrameType(typ byte) bool {
	return typ >= frameHello && typ <= frameResumeErr
}

// readTunnelFrame reads one complete protocol frame from any carrier; the
// carrier's own readTunnelMsg enforces its dialect (the tunnel protocol is
// binary-only — VPN-R15 — which the WebSocket impl checks, and a body needs
// no check beyond the length prefix).
func readTunnelFrame(s tunnelStream) ([]byte, error) {
	return s.readTunnelMsg()
}

// validTunnelLabel is d106's label rule: at most tunnelLabelMax bytes of
// printable ASCII. The label is logged on both nodes and echoed in the status
// surface, so a control character would forge a record or split a journal
// field; nothing legitimate needs one.
func validTunnelLabel(label string) bool {
	if len(label) > tunnelLabelMax {
		return false
	}
	for i := 0; i < len(label); i++ {
		if c := label[i]; c < 0x20 || c > 0x7e {
			return false
		}
	}
	return true
}

// encodeHello renders the opening HELLO payload: magic, version, then the
// non-secret client label (VPN-R16). Length-prefixed so a label change can
// never shift the version bytes.
func encodeHello(label string) ([]byte, error) {
	if !validTunnelLabel(label) {
		return nil, fmt.Errorf("%w: client label must be 0..%d printable ASCII characters", errProtocol, tunnelLabelMax)
	}
	buf := make([]byte, 0, len(tunnelMagic)+2+len(label))
	buf = append(buf, tunnelMagic...)
	buf = append(buf, byte(tunnelVersion), byte(len(label)))
	buf = append(buf, label...)
	return buf, nil
}

// decodeHello validates the magic/version/label triple. A wrong magic means
// this is not the tunnel protocol at all; a wrong version means the peer
// speaks a protocol version we do not — both are fatal to the session.
func decodeHello(payload []byte) (version byte, label string, err error) {
	if len(payload) < len(tunnelMagic)+2 {
		return 0, "", fmt.Errorf("%w: truncated HELLO", errProtocol)
	}
	if string(payload[:len(tunnelMagic)]) != tunnelMagic {
		return 0, "", fmt.Errorf("%w: bad HELLO magic", errProtocol)
	}
	version = payload[len(tunnelMagic)]
	if version != tunnelVersion {
		return 0, "", fmt.Errorf("%w: peer speaks version %d, we speak %d", errProtocol, version, tunnelVersion)
	}
	ll := int(payload[len(tunnelMagic)+1])
	if ll > tunnelLabelMax || len(payload) != len(tunnelMagic)+2+ll {
		return 0, "", fmt.Errorf("%w: bad HELLO label length", errProtocol)
	}
	label = string(payload[len(tunnelMagic)+2:])
	if !validTunnelLabel(label) {
		return 0, "", fmt.Errorf("%w: client label must be printable ASCII", errProtocol)
	}
	return version, label, nil
}
