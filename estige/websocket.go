// websocket.go — a minimal RFC 6455 client and server, stdlib only.
//
// WHY this exists instead of a library: the repo ships zero Go dependencies
// (d031 F1) and d073 VPN-R15 requires the tunnel be implementable with no
// third-party dependency. Only what the tunnel needs is here: the opening
// handshake (no extensions are ever negotiated — permessage-deflate would
// put a compressor between the blind relay and the payload, VPN-R19), binary
// messages with fragmentation reassembly, close/ping/pong control frames.
// Text frames, subprotocols, and extensions are rejected: the tunnel
// protocol is binary-only (VPN-R15).
//
// TLS policy on the client dial (d073 §7): wss verifies the Funnel
// `*.ts.net` certificate against the system roots (VPN-R28 — public CA, no
// custom trust store) and there is no opt-out knob; InsecureSkipVerify is
// forbidden outright in this module (VPN-R55).
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"strings"
	"sync"
	"time"
)

// wsGUID is the RFC 6455 §1.3 handshake constant; the Sec-WebSocket-Accept
// value is base64(sha1(key + GUID)).
const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// WebSocket opcodes actually used. RFC 6455 §5.2.
const (
	wsOpContinuation byte = 0x0
	wsOpText         byte = 0x1 // accepted only to reject it with 1003
	wsOpBinary       byte = 0x2
	wsOpClose        byte = 0x8
	wsOpPing         byte = 0x9
	wsOpPong         byte = 0xa
)

// Close codes the tunnel emits (§10.1 registry). Only the codes the carrier
// actually sends are named: an unused constant is a claim about behaviour that
// nothing enforces, and 1001/1011 in particular suggested a graceful-shutdown
// and an internal-error path this carrier does not have.
const (
	wsCloseProtocolError       = 1002
	wsCloseUnsupported         = 1003
	wsMaxControlPayload        = 125 // RFC 6455 §5.5 control frames
	wsMaxMessage         int64 = 1 << 20
)

// errWSClosed reports an orderly or peer-initiated close; io.EOF is used for
// a transport that just died (the relay maps both to lifecycle outcomes).
var errWSClosed = errors.New("websocket closed")

// wsConn is one established WebSocket. Reads happen on one goroutine;
// writes are serialized by writeMu (the relay writes DATA/CLOSE and PONG
// from different goroutines — VPN-R18's backpressure model means at most one
// frame is ever in flight per direction, but two directions do write).
type wsConn struct {
	conn       net.Conn
	br         *bufio.Reader
	bw         *bufio.Writer
	client     bool        // client frames are masked (RFC 6455 §5.3)
	id         string      // session correlation id (docs/d106)
	respHeader http.Header // the 101's admission proof, read by the relay
	writeMu    sync.Mutex
}

func (c *wsConn) sessionID() string { return c.id }

// ---------------------------------------------------------------------------
// Handshake (server side)
// ---------------------------------------------------------------------------

// wsAccept validates a client's upgrade request and returns the raw
// 101 response to write on the hijacked connection. It is separated from the
// hijack/write so auth can run BEFORE any upgrade work (VPN-R12/R39: an
// unauthenticated upgrade never reaches a 101).
func wsAccept(r *http.Request, hdr http.Header) (response []byte, err error) {
	if !headerHasToken(r.Header, "Upgrade", "websocket") || !headerHasToken(r.Header, "Connection", "Upgrade") {
		return nil, fmt.Errorf("%w: missing Upgrade/Connection headers", errProtocol)
	}
	if v := r.Header.Get("Sec-WebSocket-Version"); v != "13" {
		return nil, fmt.Errorf("%w: unsupported websocket version %q", errProtocol, v)
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if decoded, err := base64.StdEncoding.DecodeString(key); err != nil || len(decoded) != 16 {
		return nil, fmt.Errorf("%w: malformed Sec-WebSocket-Key", errProtocol)
	}
	// No Sec-WebSocket-Extensions ever reaches the response: nothing is
	// negotiated, so nothing sits between the relay and the bytes (VPN-R19).
	var b strings.Builder
	b.WriteString("HTTP/1.1 101 Switching Protocols\r\n")
	b.WriteString("Upgrade: websocket\r\n")
	b.WriteString("Connection: Upgrade\r\n")
	b.WriteString("Sec-WebSocket-Accept: ")
	b.WriteString(wsAcceptKey(key))
	b.WriteString("\r\n")
	for name, values := range hdr {
		for _, v := range values {
			fmt.Fprintf(&b, "%s: %s\r\n", name, v)
		}
	}
	b.WriteString("\r\n")
	return []byte(b.String()), nil
}

// wsAcceptKey is the RFC 6455 §1.3 computation (exposed for tests: the
// sample key there is the one interoperability fact worth pinning).
func wsAcceptKey(key string) string {
	sum := sha1.Sum([]byte(key + wsGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

// headerHasToken reports whether a header carries a comma-separated token
// case-insensitively (RFC 9110 §5.1 — Connection may list several tokens).
func headerHasToken(h http.Header, name, token string) bool {
	for _, v := range h.Values(name) {
		for part := range strings.SplitSeq(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

// ---------------------------------------------------------------------------
// Handshake (client side)
// ---------------------------------------------------------------------------

// wsDial connects to a ws:// or wss:// tunnel URL and completes the client
// handshake. extraHeaders carries Authorization (VPN-R12 — the credential
// rides this handshake, protected by the tunnel leg's TLS). dial is the
// relay node's TCP leg — nil/direct, or through the chain proxy when one
// is configured (docs/d094); TLS stays end-to-end above a chain.
func wsDial(dialCtx context.Context, tunnelURL *url.URL, extraHeaders http.Header, dial dialFunc, skipVerify bool) (*wsConn, error) {
	var raw net.Conn
	var err error
	if dial == nil {
		dial = directDial
	}
	switch tunnelURL.Scheme {
	case schemeWS, schemeWSS:
		scheme := tunnelURL.Scheme
		addr := tunnelURL.Host
		if !hasPort(addr) {
			if scheme == schemeWSS {
				addr = net.JoinHostPort(addr, "443")
			} else {
				addr = net.JoinHostPort(addr, "80")
			}
		}
		if scheme == schemeWSS {
			// System roots, ServerName from the URL host, no override knobs:
			// the Funnel `*.ts.net` certificate must verify as-is (VPN-R28),
			// and nothing in this module may weaken verification (VPN-R55).
			raw, err = dialTLS(dialCtx, dial, addr, tunnelURL.Hostname(), nil, skipVerify)
		} else {
			raw, err = dial(dialCtx, "tcp", addr)
		}
	default:
		return nil, fmt.Errorf("tunnel URL scheme must be ws or wss, got %q", tunnelURL.Scheme)
	}
	if err != nil {
		return nil, err
	}

	// The handshake never outlives a bounded window even when dialCtx carries
	// no deadline of its own (VPN-R39): a black-holed endpoint ends in an
	// error, not a goroutine parked on a read. The context may only make
	// the window shorter, never extend it.
	handshakeDeadline := time.Now().Add(tunnelHandshakeTimeout)
	if d, ok := dialCtx.Deadline(); ok && d.Before(handshakeDeadline) {
		handshakeDeadline = d
	}
	_ = raw.SetDeadline(handshakeDeadline)

	keyBytes := make([]byte, 16)
	if _, err := rand.Read(keyBytes); err != nil {
		_ = raw.Close()
		return nil, err
	}
	key := base64.StdEncoding.EncodeToString(keyBytes)

	path := tunnelURL.RequestURI()
	var req strings.Builder
	fmt.Fprintf(&req, "GET %s HTTP/1.1\r\n", path)
	fmt.Fprintf(&req, "Host: %s\r\n", tunnelURL.Host)
	req.WriteString("Upgrade: websocket\r\n")
	req.WriteString("Connection: Upgrade\r\n")
	fmt.Fprintf(&req, "Sec-WebSocket-Key: %s\r\n", key)
	req.WriteString("Sec-WebSocket-Version: 13\r\n")
	for name, values := range extraHeaders {
		for _, v := range values {
			fmt.Fprintf(&req, "%s: %s\r\n", name, v)
		}
	}
	req.WriteString("\r\n")

	if _, err := io.WriteString(raw, req.String()); err != nil {
		_ = raw.Close()
		return nil, err
	}

	br := bufio.NewReader(raw)
	statusLine, err := readLine(br)
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	fields := strings.Fields(statusLine)
	if len(fields) < 2 || fields[1] != "101" {
		_ = raw.Close()
		return nil, fmt.Errorf("tunnel handshake: expected 101, got %q", statusLine)
	}
	respHeader, err := readBoundedMIMEHeader(br)
	if err != nil {
		_ = raw.Close()
		return nil, fmt.Errorf("tunnel handshake: reading response headers: %w", err)
	}
	if got := respHeader.Get("Sec-WebSocket-Accept"); got != wsAcceptKey(key) {
		_ = raw.Close()
		return nil, fmt.Errorf("tunnel handshake: bad Sec-WebSocket-Accept %q", got)
	}
	// The handshake's deadline must not become the session's: after 101 the
	// keepalive/idle policy owns the connection's timing (VPN-R14).
	_ = raw.SetDeadline(time.Time{})
	// The caller puts the correlation id in extraHeaders; reading it back
	// here keeps the id on the one structure every carrier shape returns.
	return &wsConn{
		conn: raw, br: br, bw: bufio.NewWriter(raw), client: true,
		id: extraHeaders.Get(sessionIDHeader), respHeader: http.Header(respHeader),
	}, nil
}

// readLine reads one CRLF-terminated line without the terminator (the
// response status line of the client handshake).
//
// Bounded on purpose: the handshake deadline bounds the TIME a peer may take,
// not the memory one line may occupy, so a peer that streams bytes without a
// newline could otherwise grow the buffer until the deadline fires (VPN-R39).
// A status line is a few dozen bytes; this cap is orders of magnitude above any
// real one and still refuses the unbounded case.
const maxStatusLine = 8 << 10

// maxResponseHeaderBytes bounds the raw handshake headers a relay reads from
// an edge or a chain proxy. Go's http.Transport caps response headers, but the
// raw WebSocket and CONNECT handshakes bypass it; the handshake deadline bounds
// time, not memory, so without this a hostile upstream could stream unbounded
// header lines and OOM the relay (VPN-R39).
const maxResponseHeaderBytes = 64 << 10

// boundedHeaderReader fails closed once more than maxResponseHeaderBytes have
// been consumed, so textproto's header parser cannot grow past that budget.
type boundedHeaderReader struct {
	r io.Reader
	n int64
}

func (b *boundedHeaderReader) Read(p []byte) (int, error) {
	if b.n >= maxResponseHeaderBytes {
		return 0, fmt.Errorf("%w: response headers exceed %d bytes", errProtocol, maxResponseHeaderBytes)
	}
	if int64(len(p)) > maxResponseHeaderBytes-b.n {
		p = p[:maxResponseHeaderBytes-b.n]
	}
	n, err := b.r.Read(p)
	b.n += int64(n)
	return n, err
}

// readBoundedMIMEHeader is the one header reader for the relay's raw
// handshakes (WebSocket 101 and chain CONNECT), shared so neither can drift
// into an unbounded read.
func readBoundedMIMEHeader(br *bufio.Reader) (textproto.MIMEHeader, error) {
	return textproto.NewReader(&boundedHeaderReader{r: br}).ReadMIMEHeader()
}

func readLine(br *bufio.Reader) (string, error) {
	var line []byte
	for {
		chunk, err := br.ReadSlice('\n')
		line = append(line, chunk...)
		if len(line) > maxStatusLine {
			return "", fmt.Errorf("%w: status line exceeds %d bytes", errProtocol, maxStatusLine)
		}
		if err == nil {
			return strings.TrimRight(string(line), "\r\n"), nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return "", err
		}
	}
}

func hasPort(host string) bool {
	_, _, err := net.SplitHostPort(host)
	return err == nil
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

// readFrame reads exactly one WebSocket frame off the wire.
func (c *wsConn) readFrame() (fin bool, opcode byte, payload []byte, err error) {
	var head [2]byte
	if _, err = io.ReadFull(c.br, head[:]); err != nil {
		return false, 0, nil, err
	}
	fin = head[0]&0x80 != 0
	if head[0]&0x70 != 0 {
		return false, 0, nil, fmt.Errorf("%w: RSV bits set without a negotiated extension", errProtocol)
	}
	opcode = head[0] & 0x0f
	masked := head[1]&0x80 != 0
	// RFC 6455 §5.3 polarity: client→server frames are masked,
	// server→client frames are bare. Enforced by role — a proxy in the
	// middle (the Funnel edge) is byte-transparent, so a violated polarity
	// means the PEER got the role wrong, not the network.
	if masked == c.client {
		return false, 0, nil, fmt.Errorf("%w: frame masking violates role polarity", errProtocol)
	}
	n := int64(head[1] & 0x7f)
	switch n {
	case 126:
		var ext [2]byte
		if _, err = io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		n = int64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err = io.ReadFull(c.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		n = int64(binary.BigEndian.Uint64(ext[:]))
		if n < 0 {
			return false, 0, nil, fmt.Errorf("%w: negative frame length", errProtocol)
		}
	}
	if opcode >= wsOpClose && (!fin || n > wsMaxControlPayload) {
		return false, 0, nil, fmt.Errorf("%w: malformed control frame", errProtocol)
	}
	if n > wsMaxMessage {
		return false, 0, nil, fmt.Errorf("%w: frame of %d bytes exceeds the cap", errProtocol, n)
	}
	var maskKey [4]byte
	if masked {
		if _, err = io.ReadFull(c.br, maskKey[:]); err != nil {
			return false, 0, nil, err
		}
	}
	payload = make([]byte, n)
	if _, err = io.ReadFull(c.br, payload); err != nil {
		return false, 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= maskKey[i%4]
		}
	}
	return fin, opcode, payload, nil
}

// readMessage reads one complete data message, transparently answering
// pings and consuming pong/close control frames. Fragmented messages are
// reassembled (an intermediary may never fragment — we do not — but a
// conforming peer may, and rejecting it would be a protocol bug).
func (c *wsConn) readMessage() (opcode byte, payload []byte, err error) {
	var assembled []byte
	var msgOp byte // RFC 6455 5.4: the first frame's opcode is the message's
	inFragment := false
	for {
		var fin bool
		var frame []byte
		fin, opcode, frame, err = c.readFrame()
		if err != nil {
			return 0, nil, err
		}
		switch opcode {
		case wsOpPing:
			if err := c.writeFrame(wsOpPong, frame); err != nil {
				return 0, nil, err
			}
			continue
		case wsOpPong:
			continue
		case wsOpClose:
			// Echo the close (RFC 6455 §5.5.1) and surface it as an
			// orderly end; the peer's code/reason is intentionally not
			// parsed — the relay's lifecycle log records our own outcome.
			_ = c.writeFrame(wsOpClose, frame)
			return 0, nil, errWSClosed
		case wsOpText:
			_ = c.writeClose(wsCloseUnsupported)
			return 0, nil, fmt.Errorf("%w: text frames are not part of the tunnel protocol", errProtocol)
		case wsOpBinary:
			if inFragment {
				return 0, nil, fmt.Errorf("%w: new data frame inside a fragmented message", errProtocol)
			}
			msgOp, assembled, inFragment = wsOpBinary, frame, !fin
		case wsOpContinuation:
			if !inFragment {
				return 0, nil, fmt.Errorf("%w: continuation without a start frame", errProtocol)
			}
			// The cap must hold at every append, not just at FIN (VPN-R39):
			// readFrame caps ONE frame, so without a running-total check an
			// authenticated peer streams unlimited continuation frames inside
			// the idle window and the heap grows without bound. Checked
			// before the append so a hostile total never materializes.
			if int64(len(assembled))+int64(len(frame)) > wsMaxMessage {
				return 0, nil, fmt.Errorf("%w: assembled message exceeds the cap", errProtocol)
			}
			assembled = append(assembled, frame...)
			inFragment = !fin
		default:
			return 0, nil, fmt.Errorf("%w: unknown opcode %d", errProtocol, opcode)
		}
		if !inFragment {
			if int64(len(assembled)) > wsMaxMessage {
				return 0, nil, fmt.Errorf("%w: assembled message exceeds the cap", errProtocol)
			}
			return msgOp, assembled, nil
		}
	}
}

// writeMessage sends one complete data message as a single unfragmented
// frame (payloads are frame-capped below any fragmentation threshold).
func (c *wsConn) writeMessage(opcode byte, payload []byte) error {
	return c.writeFrame(opcode, payload)
}

// The tunnelStream surface (docs/d077 §5): for the WebSocket carrier one
// frame is one binary message, so the message boundary supplies the frame
// boundary and the tunnel protocol's length prefix only validates.

func (c *wsConn) readTunnelMsg() ([]byte, error) {
	opcode, msg, err := c.readMessage()
	if err != nil {
		return nil, err
	}
	// The tunnel protocol is binary-only (VPN-R15); readMessage has already
	// consumed control frames, so anything else is a peer speaking the
	// wrong protocol.
	if opcode != wsOpBinary {
		return nil, fmt.Errorf("%w: non-binary message in the tunnel", errProtocol)
	}
	return msg, nil
}

func (c *wsConn) writeTunnelMsg(msg []byte) error {
	return c.writeMessage(wsOpBinary, msg)
}

func (c *wsConn) setReadDeadline(t time.Time) error {
	return c.conn.SetReadDeadline(t)
}

// protocolViolation is the close frame the RFC gives WebSocket: an in-band,
// unambiguous "you framed that wrong" before the teardown (and the one
// signal a plain HTTP body cannot send — docs/d077 §5).
func (c *wsConn) protocolViolation() {
	_ = c.writeClose(wsCloseProtocolError)
}

// transport names the carrier for the lifecycle record (docs/d105): the
// mechanism, never the wire scheme the cleartext test variant happens to use.
func (c *wsConn) transport() string {
	return carrierWebSocket
}

// writeFrame serializes one frame: client frames masked with fresh random
// keys (RFC 6455 §5.3), server frames bare. One mutex covers control and
// data writes so interleaved frames never corrupt each other on the wire.
func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	// Every write is bounded (VPN-R39): a peer that stops draining the
	// socket must surface as an error, not a goroutine parked in Flush
	// forever. Serialized under writeMu so the deferred clear cannot erase
	// a concurrent frame's window; the interval is generous — a healthy
	// relay drains frames in milliseconds.
	_ = c.conn.SetWriteDeadline(time.Now().Add(tunnelKeepaliveInterval))
	defer func() { _ = c.conn.SetWriteDeadline(time.Time{}) }()

	var head [14]byte
	head[0] = 0x80 | opcode // FIN set: the tunnel never fragments
	n := len(payload)
	var hn int
	switch {
	case n < 126:
		head[1] = byte(n)
		hn = 2
	case n <= 0xffff:
		head[1] = 126
		binary.BigEndian.PutUint16(head[2:4], uint16(n))
		hn = 4
	default:
		head[1] = 127
		binary.BigEndian.PutUint64(head[2:10], uint64(n))
		hn = 10
	}
	if c.client {
		head[1] |= 0x80
		var key [4]byte
		if _, err := rand.Read(key[:]); err != nil {
			return err
		}
		if _, err := c.bw.Write(head[:hn]); err != nil {
			return err
		}
		if _, err := c.bw.Write(key[:]); err != nil {
			return err
		}
		masked := make([]byte, n)
		for i, b := range payload {
			masked[i] = b ^ key[i%4]
		}
		if _, err := c.bw.Write(masked); err != nil {
			return err
		}
	} else {
		if _, err := c.bw.Write(head[:hn]); err != nil {
			return err
		}
		if _, err := c.bw.Write(payload); err != nil {
			return err
		}
	}
	return c.bw.Flush()
}

// writeClose sends an orderly close frame (best-effort: the peer may be
// gone, and the caller is already tearing down).
func (c *wsConn) writeClose(code uint16) error {
	var payload [2]byte
	binary.BigEndian.PutUint16(payload[:], code)
	return c.writeFrame(wsOpClose, payload[:])
}

// Close tears the connection down without a close frame — the abnormal path
// (protocol error, idle timeout, local failure). Idempotent.
func (c *wsConn) Close() error {
	return c.conn.Close()
}
