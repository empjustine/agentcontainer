package main

import (
	"bytes"
	"context"
	"crypto"
	"crypto/mldsa"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"os"
	"sync"
	"testing"
	"time"
)

func testChannelMaterial(t *testing.T, priv crypto.Signer) (tls.Certificate, *x509.Certificate) {
	t.Helper()
	der, err := mintPrincipalCertificate(priv, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	cert, err := parsePrincipalCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}, cert
}

func channelHandshake(t *testing.T, clientCfg, serverCfg *tls.Config) (tls.ConnectionState, tls.ConnectionState, error) {
	t.Helper()
	clientSide, serverSide := net.Pipe()
	defer clientSide.Close()
	defer serverSide.Close()
	deadline := time.Now().Add(3 * time.Second)
	_ = clientSide.SetDeadline(deadline)
	_ = serverSide.SetDeadline(deadline)
	handshakeCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	client := tls.Client(clientSide, clientCfg)
	server := tls.Server(serverSide, serverCfg)
	errs := make(chan error, 2)
	go func() { errs <- client.HandshakeContext(handshakeCtx) }()
	go func() { errs <- server.HandshakeContext(handshakeCtx) }()
	for range 2 {
		select {
		case err := <-errs:
			if err != nil {
				return tls.ConnectionState{}, tls.ConnectionState{}, err
			}
		case <-time.After(5 * time.Second):
			return tls.ConnectionState{}, tls.ConnectionState{}, errors.New("handshake timed out")
		}
	}
	return client.ConnectionState(), server.ConnectionState(), nil
}

func TestChannelTLSConfigs(t *testing.T) {
	relayLocal, relayCert := testChannelMaterial(t, testHostKey(t))
	exitLocal, exitCert := testChannelMaterial(t, testHostKey(t))
	otherLocal, otherCert := testChannelMaterial(t, testHostKey(t))

	clientCfg, err := clientChannelTLSConfig(relayLocal, []*x509.Certificate{exitCert})
	if err != nil {
		t.Fatal(err)
	}
	serverCfg, err := serverChannelTLSConfig(exitLocal, []*x509.Certificate{otherCert, relayCert})
	if err != nil {
		t.Fatal(err)
	}
	for _, cfg := range []*tls.Config{clientCfg, serverCfg} {
		if cfg.MinVersion != tls.VersionTLS13 || !cfg.SessionTicketsDisabled {
			t.Fatal("TLS floor or ticket policy drifted")
		}
		if len(cfg.CurvePreferences) != 1 || cfg.CurvePreferences[0] != tls.X25519MLKEM768 {
			t.Fatal("key exchange is not pinned to the hybrid group")
		}
		if cfg.InsecureSkipVerify || cfg.VerifyPeerCertificate != nil || cfg.VerifyConnection != nil {
			t.Fatal("verification was handed to a callback or skipped")
		}
	}
	if clientCfg.ServerName != channelName || clientCfg.RootCAs == nil {
		t.Fatal("client did not pin a name and certificate pool")
	}
	if serverCfg.ClientAuth != tls.RequireAndVerifyClientCert || serverCfg.ClientCAs == nil {
		t.Fatal("server did not require and pin a certificate pool")
	}
	clientState, serverState, err := channelHandshake(t, clientCfg, serverCfg)
	if err != nil {
		t.Fatalf("pinned handshake: %v", err)
	}
	if clientState.CurveID != tls.X25519MLKEM768 || serverState.CurveID != tls.X25519MLKEM768 {
		t.Fatalf("inner session negotiated %v/%v", clientState.CurveID, serverState.CurveID)
	}

	wrongCfg, err := clientChannelTLSConfig(relayLocal, []*x509.Certificate{otherCert})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := channelHandshake(t, wrongCfg, serverCfg); err == nil {
		t.Fatal("unpinned client certificate was accepted")
	}
	if _, err := clientChannelTLSConfig(relayLocal, nil); err == nil {
		t.Fatal("missing peer certificate accepted")
	}
	if _, err := serverChannelTLSConfig(exitLocal, nil); err == nil {
		t.Fatal("empty admitted set accepted")
	}
	_ = otherLocal
}

type channelTestStream struct {
	mu         sync.Mutex
	in         chan []byte
	out        [][]byte
	closed     chan struct{}
	once       sync.Once
	violations int
	deadline   time.Time
}

func newChannelTestStream() *channelTestStream {
	return &channelTestStream{in: make(chan []byte, 4), closed: make(chan struct{})}
}

func (s *channelTestStream) readTunnelMsg() ([]byte, error) {
	select {
	case msg := <-s.in:
		return msg, nil
	case <-s.closed:
		return nil, os.ErrClosed
	}
}

func (s *channelTestStream) writeTunnelMsg(msg []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.out = append(s.out, bytes.Clone(msg))
	return nil
}

func (s *channelTestStream) setReadDeadline(t time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deadline = t
	return nil
}

func (s *channelTestStream) protocolViolation() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.violations++
}

func (s *channelTestStream) transport() string { return carrierWebSocket }
func (s *channelTestStream) sessionID() string { return "test-session" }

func (s *channelTestStream) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

func TestChannelConnByteStream(t *testing.T) {
	stream := newChannelTestStream()
	stream.in <- []byte("hello")
	stream.in <- []byte("world")
	conn := newChannelConn(stream)
	buf := make([]byte, 3)
	if n, err := conn.Read(buf); err != nil || string(buf[:n]) != "hel" {
		t.Fatalf("first read = %q, %v", buf[:n], err)
	}
	buf = make([]byte, 5)
	if n, err := conn.Read(buf); err != nil || string(buf[:n]) != "lo" {
		t.Fatalf("second read = %q, %v", buf[:n], err)
	}
	buf = make([]byte, 8)
	if n, err := conn.Read(buf); err != nil || string(buf[:n]) != "world" {
		t.Fatalf("final read = %q, %v", buf[:n], err)
	}
	if n, err := conn.Write([]byte("ping")); err != nil || n != 4 {
		t.Fatalf("write = %d, %v", n, err)
	}
	stream.mu.Lock()
	defer stream.mu.Unlock()
	if len(stream.out) != 1 || string(stream.out[0]) != "ping" {
		t.Fatalf("stream writes = %q", stream.out)
	}
}

func TestChannelConnLifecycle(t *testing.T) {
	stream := newChannelTestStream()
	conn := newChannelConn(stream)
	if conn.LocalAddr().String() != "0.0.0.0:0" || conn.RemoteAddr().String() != "0.0.0.0:0" {
		t.Fatal("adapter exposed a non-placeholder address")
	}
	if err := conn.SetWriteDeadline(time.Now()); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	if err := conn.SetReadDeadline(deadline); err != nil {
		t.Fatal(err)
	}
	stream.mu.Lock()
	got := stream.deadline
	stream.mu.Unlock()
	if !got.Equal(deadline) {
		t.Fatal("read deadline did not reach the carrier")
	}
	_ = stream.Close()
	if _, err := conn.Read(make([]byte, 1)); err == nil {
		t.Fatal("read after close succeeded")
	}
	stream.mu.Lock()
	violations := stream.violations
	stream.mu.Unlock()
	if violations != 1 {
		t.Fatalf("protocol violations = %d", violations)
	}
}

type pairedStream struct {
	in     chan []byte
	other  *pairedStream
	closed chan struct{}
	once   sync.Once
}

func newPairedStreams(buffer int) (*pairedStream, *pairedStream) {
	a := &pairedStream{in: make(chan []byte, buffer), closed: make(chan struct{})}
	b := &pairedStream{in: make(chan []byte, buffer), closed: make(chan struct{})}
	a.other, b.other = b, a
	return a, b
}

func (s *pairedStream) readTunnelMsg() ([]byte, error) {
	select {
	case msg := <-s.in:
		return msg, nil
	case <-s.closed:
		return nil, os.ErrClosed
	}
}

func (s *pairedStream) writeTunnelMsg(msg []byte) error {
	select {
	case s.other.in <- bytes.Clone(msg):
		return nil
	case <-s.closed:
		return os.ErrClosed
	}
}

func (s *pairedStream) setReadDeadline(time.Time) error { return nil }
func (s *pairedStream) protocolViolation()              {}
func (s *pairedStream) transport() string               { return carrierWebSocket }
func (s *pairedStream) sessionID() string               { return "paired" }
func (s *pairedStream) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

func TestInnerHandshakeOverCarrier(t *testing.T) {
	relayLocal, relayCert := testChannelMaterial(t, testHostKey(t))
	exitLocal, exitCert := testChannelMaterial(t, testHostKey(t))
	clientStream, serverStream := newPairedStreams(64)
	defer clientStream.Close()
	defer serverStream.Close()

	type outcome struct {
		conn *tls.Conn
		err  error
	}
	results := make(chan outcome, 2)
	go func() {
		conn, err := clientChannelHandshake(context.Background(), clientStream, relayLocal, []*x509.Certificate{exitCert})
		results <- outcome{conn, err}
	}()
	go func() {
		conn, err := serverChannelHandshake(context.Background(), serverStream, exitLocal, []*x509.Certificate{relayCert})
		results <- outcome{conn, err}
	}()
	connected := make([]*tls.Conn, 0, 2)
	for range 2 {
		select {
		case got := <-results:
			if got.err != nil {
				t.Fatalf("handshake: %v", got.err)
			}
			connected = append(connected, got.conn)
		case <-time.After(5 * time.Second):
			t.Fatal("handshake timed out")
		}
	}
	clientConn, serverConn := connected[0], connected[1]
	defer clientConn.Close()
	defer serverConn.Close()
	if _, err := clientConn.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 5)
	if _, err := serverConn.Read(buf); err != nil || string(buf) != "hello" {
		t.Fatalf("application data = %q, %v", buf, err)
	}
}

// d169's refusal matrix: the library's clock check is the whole guard, so a
// certificate minted outside its own validity window must fail the handshake —
// never widen an admission decision, never skip the check.
func TestChannelRefusesCertificatesOutsideTheValidityWindow(t *testing.T) {
	relayLocal, relayCert := testChannelMaterial(t, testHostKey(t))
	priv := testHostKey(t)
	cases := map[string]time.Time{
		// NotAfter sits 15 years after the mint, so only a mint past that
		// window is expired; NotBefore is 24 h back, so a mint two days ahead
		// has not started yet.
		"expired":       time.Now().AddDate(-channelValidYears-1, 0, 0),
		"not yet valid": time.Now().Add(2 * channelBackdate),
	}
	for name, mintedAt := range cases {
		t.Run(name, func(t *testing.T) {
			der, err := mintPrincipalCertificate(priv, mintedAt)
			if err != nil {
				t.Fatal(err)
			}
			bad, err := parsePrincipalCertificate(der)
			if err != nil {
				t.Fatalf("the shape is valid; only the window is not: %v", err)
			}
			local := tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}
			serverCfg, err := serverChannelTLSConfig(local, []*x509.Certificate{relayCert})
			if err != nil {
				t.Fatal(err)
			}
			pinned, err := clientChannelTLSConfig(relayLocal, []*x509.Certificate{bad})
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err := channelHandshake(t, pinned, serverCfg); err == nil {
				t.Fatal("a channel certificate outside its validity window was accepted")
			}
		})
	}
}

// d169's key-exchange law: the inner session runs the hybrid group or no
// session at all. The refusal is the load-bearing half — inheriting the
// toolchain's defaults negotiated classical X25519 against an older peer and
// said nothing, which is the case NIST IR 8547 retires.
func TestChannelRefusesClassicalKeyExchange(t *testing.T) {
	relayLocal, relayCert := testChannelMaterial(t, testHostKey(t))
	exitLocal, exitCert := testChannelMaterial(t, testHostKey(t))
	clientCfg, err := clientChannelTLSConfig(relayLocal, []*x509.Certificate{exitCert})
	if err != nil {
		t.Fatal(err)
	}
	serverCfg, err := serverChannelTLSConfig(exitLocal, []*x509.Certificate{relayCert})
	if err != nil {
		t.Fatal(err)
	}

	classical := clientCfg.Clone()
	classical.CurvePreferences = []tls.CurveID{tls.X25519}
	if _, _, err := channelHandshake(t, classical, serverCfg); err == nil {
		t.Fatal("a classical-only client completed the inner handshake")
	}
}

// d284's phase A, end to end at the channel layer: both ends present ML-DSA
// certificates, the library verifies the pinned pool, and the hybrid group
// still carries the session.
func TestChannelHandshakeWithMLDSAIdentities(t *testing.T) {
	relayLocal, relayCert := testChannelMaterial(t, testMLDSAKey(t))
	exitLocal, exitCert := testChannelMaterial(t, testMLDSAKey(t))
	if _, ok := relayCert.PublicKey.(*mldsa.PublicKey); !ok {
		t.Fatalf("relay certificate key = %T, want ML-DSA", relayCert.PublicKey)
	}
	clientCfg, err := clientChannelTLSConfig(relayLocal, []*x509.Certificate{exitCert})
	if err != nil {
		t.Fatal(err)
	}
	serverCfg, err := serverChannelTLSConfig(exitLocal, []*x509.Certificate{relayCert})
	if err != nil {
		t.Fatal(err)
	}
	clientState, serverState, err := channelHandshake(t, clientCfg, serverCfg)
	if err != nil {
		t.Fatalf("ML-DSA channel handshake: %v", err)
	}
	if clientState.CurveID != tls.X25519MLKEM768 || serverState.CurveID != tls.X25519MLKEM768 {
		t.Fatalf("inner session negotiated %v/%v", clientState.CurveID, serverState.CurveID)
	}
}

// A carrier that rewrites a record cannot smuggle a frame through: the record
// layer rejects it and the session dies, which is the "tampered carrier fails
// the session" half of d169's matrix.
func TestTamperedCarrierEndsTheSession(t *testing.T) {
	relayLocal, relayCert := testChannelMaterial(t, testHostKey(t))
	exitLocal, exitCert := testChannelMaterial(t, testHostKey(t))
	clientStream, serverStream := newPairedStreams(64)
	defer clientStream.Close()
	defer serverStream.Close()

	type outcome struct {
		conn *tls.Conn
		err  error
	}
	results := make(chan outcome, 2)
	go func() {
		conn, err := clientChannelHandshake(context.Background(), clientStream, relayLocal, []*x509.Certificate{exitCert})
		results <- outcome{conn, err}
	}()
	go func() {
		conn, err := serverChannelHandshake(context.Background(), serverStream, exitLocal, []*x509.Certificate{relayCert})
		results <- outcome{conn, err}
	}()
	connected := make([]*tls.Conn, 0, 2)
	for range 2 {
		select {
		case got := <-results:
			if got.err != nil {
				t.Fatalf("handshake: %v", got.err)
			}
			connected = append(connected, got.conn)
		case <-time.After(5 * time.Second):
			t.Fatal("handshake timed out")
		}
	}
	clientConn, serverConn := connected[0], connected[1]
	defer clientConn.Close()
	defer serverConn.Close()

	if _, err := clientConn.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	// The record waits in the server stream's inbox; rewrite one byte of it.
	record := <-serverStream.in
	record[len(record)-1] ^= 0xff
	serverStream.in <- record
	_ = serverConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := serverConn.Read(make([]byte, 5)); err == nil {
		t.Fatal("a tampered record was accepted")
	}
}
