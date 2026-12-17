package main

// observability_test.go — docs/d106's record shape, docs/d155's journal
// transport, and the status surface that reads the same state.

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// stubStream is the minimum tunnelStream the registry tests need: a closed
// channel is the whole behaviour (Close is the drain's only verb).
type stubStream struct {
	id     string
	closed chan struct{}
	once   sync.Once
}

func newStubStream(id string) *stubStream {
	return &stubStream{id: id, closed: make(chan struct{})}
}

func (s *stubStream) readTunnelMsg() ([]byte, error)  { return nil, os.ErrClosed }
func (s *stubStream) writeTunnelMsg([]byte) error     { return os.ErrClosed }
func (s *stubStream) setReadDeadline(time.Time) error { return nil }
func (s *stubStream) protocolViolation()              {}
func (s *stubStream) transport() string               { return carrierH2Unbounded }
func (s *stubStream) sessionID() string               { return s.id }
func (s *stubStream) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

func TestSessionIDGrammar(t *testing.T) {
	good, err := newSessionID()
	if err != nil {
		t.Fatal(err)
	}
	if !validSessionID(good) {
		t.Fatalf("minted id %q does not satisfy its own grammar", good)
	}
	for _, bad := range []string{"", "abc", strings.Repeat("A", 32), strings.Repeat("g", 32), good + "0"} {
		if validSessionID(bad) {
			t.Errorf("validSessionID(%q) = true, want false", bad)
		}
	}
}

func TestSessionRecordPairsIDAndOmitsSecrets(t *testing.T) {
	var buf strings.Builder
	restore := captureTo(&buf)
	defer restore()

	id := strings.Repeat("ab", 16)
	sessionRecord{
		Role: roleExit, Event: eventOpen, ID: id, Key: "default",
		Label: "deck", Via: viaConnect, Transport: carrierH2Unbounded, Target: "api.example:443",
	}.emit()
	sessionRecord{
		Role: roleExit, Event: eventClose, ID: id, Key: "default",
		Label: "deck", Via: viaConnect, Transport: carrierH2Unbounded, Target: "api.example:443",
		Up: 10, Down: 20, Duration: 5, Outcome: outcomeClosed,
	}.emit()

	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("want open+close, got %d lines:\n%s", len(lines), buf.String())
	}
	for _, want := range []string{"role=exit", "id=" + id, "key=default"} {
		for _, line := range lines {
			if !strings.Contains(line, want) {
				t.Errorf("record missing %q: %s", want, line)
			}
		}
	}
	if !strings.Contains(lines[1], "bytes_up=10") || !strings.Contains(lines[1], "bytes_down=20") ||
		!strings.Contains(lines[1], "outcome=closed") {
		t.Errorf("close record lacks its totals: %s", lines[1])
	}
	if strings.Contains(buf.String(), "Bearer") || strings.Contains(buf.String(), "token") {
		t.Fatalf("credential-shaped text reached a record:\n%s", buf.String())
	}
}

// The close record carries the peer's abort reason as a field: d271 says the
// receiver logs outcome=peer-abort plus the reason's name, and d106 says a
// session fact belongs on the record, not in a sentence beside it.
func TestCloseRecordCarriesThePeerAbortReason(t *testing.T) {
	rec := sessionRecord{
		Role: roleExit, Event: eventClose, ID: strings.Repeat("ab", 16), Key: "default",
		Via: viaConnect, Transport: carrierH2Unbounded, Target: "api.example:443",
		Outcome: outcomePeerAbort, Abort: abortReasonName(abortLocalError), Duration: 5,
	}
	line := rec.text()
	if !strings.Contains(line, "outcome=peer-abort abort=local-error") {
		t.Fatalf("outcome and reason must share the close record: %s", line)
	}
	got := map[string]string{}
	for _, f := range rec.fields() {
		got[f.name] = f.value
	}
	if got["ABORT"] != "local-error" || got["OUTCOME"] != outcomePeerAbort {
		t.Fatalf("journal fields lost the reason: %v", got)
	}
	// Only a close carries a reason: nothing else has received one.
	open := rec
	open.Event = eventOpen
	if strings.Contains(open.text(), "abort=") {
		t.Fatalf("open record carries an abort reason: %s", open.text())
	}
	for _, f := range open.fields() {
		if f.name == "ABORT" {
			t.Fatalf("open record carries the journal ABORT field: %v", open.fields())
		}
	}
}

// captureTo installs a sink that appends to buf. The stream sink would need
// log.SetOutput, but this is also the hook the journal tests use.
func captureTo(buf *strings.Builder) func() {
	prev := activeSink
	activeSink = sinkFunc(func(_ severity, text string, _ []journalField) {
		buf.WriteString(text)
		buf.WriteString("\n")
	})
	return func() { activeSink = prev }
}

type sinkFunc func(severity, string, []journalField)

func (f sinkFunc) emit(s severity, text string, fields []journalField) { f(s, text, fields) }

// TestAccessRecordIsOneLogfmtLine is d269's shape: the request line the stock
// Combined Log Format used to write is now a record like the session lines
// beside it, so one reader predicate covers the stream.
func TestAccessRecordIsOneLogfmtLine(t *testing.T) {
	var buf strings.Builder
	defer captureTo(&buf)()

	r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/vpn", nil)
	r.RemoteAddr = "127.0.0.1:5555"
	r.Header.Set("User-Agent", "Go-http-client/2.0")
	logAccess(r, http.StatusOK, 42228, time.Now().Add(-20*time.Millisecond))

	line := strings.TrimSpace(buf.String())
	if !strings.HasPrefix(line, "ts=") {
		t.Fatalf("the record must lead with its clock: %s", line)
	}
	for _, want := range []string{
		" role=exit ", " event=request ", " status=200 ", " bytes=42228 ",
		" duration_ms=", " method=POST ", ` uri="/vpn" `, " proto=",
		" remote=127.0.0.1 ", ` referrer="-" `, ` ua="Go-http-client/2.0"`,
	} {
		if !strings.Contains(line, want) {
			t.Errorf("access record missing %q: %s", want, line)
		}
	}
	if strings.Contains(line, " - - [") {
		t.Fatalf("a Combined Log Format line survived d269: %s", line)
	}
	if strings.Contains(buf.String(), "5555") {
		t.Fatalf("the client's ephemeral port reached the record: %s", line)
	}
}

// TestAccessRecordQuotesTheClientStrings: uri/ua are the client's bytes, so a
// space or a newline must not forge a second record.
func TestAccessRecordQuotesTheClientStrings(t *testing.T) {
	line := accessRecord{
		Role: roleExit, Status: 200, Method: "GET",
		URI: "/a b\nrole=exit event=refused", Proto: "HTTP/1.1",
		Remote: "127.0.0.1", Referrer: "-", UserAgent: "x y",
	}.text()
	if strings.Contains(line, "\n") {
		t.Fatalf("a newline escaped into the record: %q", line)
	}
	if !strings.Contains(line, `uri="/a b\nrole=exit event=refused"`) {
		t.Fatalf("uri was not quoted: %s", line)
	}
}

// TestAccessRecordFieldsCarryTheJournalNames: d155's field set on the access
// entry, with no TS of its own (journald stamps __REALTIME_TIMESTAMP).
func TestAccessRecordFieldsCarryTheJournalNames(t *testing.T) {
	rec := accessRecord{
		Role: roleExit, Status: 101, Bytes: 688, DurationMS: 3, Method: "GET",
		URI: "/vpn", Proto: "HTTP/1.1", Remote: "127.0.0.1",
		Referrer: "-", UserAgent: "-",
	}
	got := map[string]string{}
	for _, f := range rec.fields() {
		got[f.name] = f.value
	}
	want := map[string]string{
		"EVENT": "request", "ROLE": "exit", "STATUS": "101", "BYTES": "688",
		"DURATION_MS": "3", "METHOD": "GET", "URI": "/vpn", "PROTO": "HTTP/1.1",
		"REMOTE": "127.0.0.1", "REFERRER": "-", "USER_AGENT": "-",
	}
	for name, value := range want {
		if got[name] != value {
			t.Errorf("field %s = %q, want %q", name, got[name], value)
		}
	}
	if _, ok := got["TS"]; ok {
		t.Error("journald stamps its own clock; the access entry must not carry TS")
	}
}

func TestJournalDatagramCarriesBothSeverities(t *testing.T) {
	dgram := journalDatagram(sevWarn, "hello", []journalField{{"EVENT", eventRefused}})
	for _, want := range []string{"PRIORITY=4\n", "SEVERITY_NUMBER=13\n", "MESSAGE=hello\n", "EVENT=refused\n"} {
		if !strings.Contains(string(dgram), want) {
			t.Errorf("datagram missing %q:\n%q", want, dgram)
		}
	}
	if !strings.HasPrefix(string(dgram), "PRIORITY=") {
		t.Errorf("PRIORITY must lead the entry, got %q", dgram)
	}
}

func TestJournalValueWithNewlineUsesBinaryForm(t *testing.T) {
	dgram := journalDatagram(sevInfo, "x", []journalField{{"TARGET", "a\nb"}})
	if strings.Contains(string(dgram), "TARGET=a\nb") {
		t.Fatalf("a newline value must not ride the text form:\n%q", dgram)
	}
	idx := strings.Index(string(dgram), "TARGET\n")
	if idx < 0 {
		t.Fatalf("binary field header missing:\n%q", dgram)
	}
	sizeOff := idx + len("TARGET\n")
	size := binary.LittleEndian.Uint64(dgram[sizeOff : sizeOff+8])
	if int(size) != len("a\nb") {
		t.Fatalf("declared size %d, want %d", size, len("a\nb"))
	}
}

func TestJournalSinkSendsToSocket(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "socket")
	addr, err := net.ResolveUnixAddr("unixgram", sock)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := net.ListenUnixgram("unixgram", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	j := &journalSink{conn: dialUnixgram(t, sock)}
	prev := activeSink
	activeSink = j
	defer func() { activeSink = prev }()
	sessionRecord{Role: roleExit, Event: eventRefused, Key: "default", Reason: "port-denied"}.emit()

	buf := make([]byte, 4096)
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	n, _, err := conn.ReadFromUnix(buf)
	if err != nil {
		t.Fatalf("no journal entry arrived: %v", err)
	}
	entry := string(buf[:n])
	for _, want := range []string{"PRIORITY=4", "SEVERITY_NUMBER=13", "EVENT=refused", "REASON=port-denied", "KEY=default"} {
		if !strings.Contains(entry, want) {
			t.Errorf("entry missing %q:\n%s", want, entry)
		}
	}
	// ts belongs to MESSAGE (the stream text is byte-identical) but never to
	// the fields: journald stamps __REALTIME_TIMESTAMP itself (d155).
	if strings.Contains(entry, "\nTS=") {
		t.Errorf("journald stamps its own clock; TS must not be a field:\n%s", entry)
	}
}

func dialUnixgram(t *testing.T, path string) net.Conn {
	t.Helper()
	conn, err := new(net.Dialer).DialContext(context.Background(), "unixgram", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// d267: the admitted-relay count is the operator's answer to "is this exit
// intentionally closed or merely idle?" — the boot warning is gone by the time
// anyone looks, and an idle exit and a closed one both list zero sessions.
func TestStatusSurfaceReportsAdmittedRelays(t *testing.T) {
	s := &server{vpn: &tunnelServer{live: newLiveRegistry()}}
	if got := s.tunnelRelayCount(); got != 0 {
		t.Fatalf("count with no admitted relay = %d", got)
	}
	s.vpn.keys = []operatorKey{{id: "relay-home"}}
	req := httptest.NewRequestWithContext(context.Background(), "GET", "/status", nil)
	w := httptest.NewRecorder()
	s.handleStatus(w, req)
	var body struct {
		Armed  bool `json:"armed"`
		Relays int  `json:"relays"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("status body: %v", err)
	}
	if !body.Armed || body.Relays != 1 {
		t.Fatalf("status = %+v", body)
	}
}

func TestStatusSurfaceReportsInFlightAndDropsOnClose(t *testing.T) {
	s := &server{vpn: &tunnelServer{live: newLiveRegistry()}}
	stream := newStubStream(strings.Repeat("cd", 16))
	live := &liveSession{id: stream.id, keyID: "default", label: "deck", via: viaConnect, target: "example:443", transport: carrierH2Unbounded, start: time.Now(), stream: stream}
	s.vpn.live.register(live)

	req := httptest.NewRequestWithContext(context.Background(), "GET", "/status", nil)
	w := httptest.NewRecorder()
	s.handleStatus(w, req)
	var body struct {
		Relays   int              `json:"relays"`
		Sessions []map[string]any `json:"sessions"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("status body: %v", err)
	}
	if len(body.Sessions) != 1 || body.Sessions[0]["id"] != stream.id || body.Sessions[0]["target"] != "example:443" {
		t.Fatalf("status snapshot = %+v", body.Sessions)
	}

	s.closeAllTunnelSessions()
	select {
	case <-stream.closed:
	case <-time.After(time.Second):
		t.Fatal("closeAllTunnelSessions did not close the live stream")
	}
	s.vpn.live.unregister(live)
	if got := s.tunnelLiveCount(); got != 0 {
		t.Fatalf("live count after removal = %d", got)
	}
}

func TestAccessURIStripsAForwardQuery(t *testing.T) {
	r := httptest.NewRequestWithContext(context.Background(), "GET", "http://origin.test/path?X-Amz-Signature=secret&a=b", nil)
	if got := accessURI(r); strings.Contains(got, "secret") || strings.Contains(got, "?") {
		t.Fatalf("forward query survived: %q", got)
	}
	rel := httptest.NewRequestWithContext(context.Background(), "GET", "/vpn?x=1", nil)
	if got := accessURI(rel); !strings.Contains(got, "x=1") {
		t.Fatalf("non-forward origin-form URI must be logged as asked: %q", got)
	}
}

// TestAdmissionLeakGuardCatchesEachNeedle: the guard itself must fail on a
// leak, so every spelling an admitted exchange uses is exercised against it.
// The earlier guard grepped "e-auth", which the shipped headers
// (`E-Relay-Auth`/`E-Exit-Auth`) do not contain, and passed vacuously.
func TestAdmissionLeakGuardCatchesEachNeedle(t *testing.T) {
	proof := authTokenEd25519 + "." + testV5Principal + ".AAAA.BBBB"
	mldsaProof := authTokenMLDSA + "." + testV5Principal + ".AAAA.BBBB"
	for _, leaked := range []string{
		"calling with " + eRelayAuthHeader + ": " + proof,
		"response " + strings.ToLower(eExitAuthHeader) + ": " + proof,
		"envelope " + proof,
		// d284's second token: an ML-DSA exchange's proof must be caught too.
		"envelope " + mldsaProof,
		"store row public=" + encodeCert(testV5CertDER),
	} {
		if admissionMaterialIn(leaked) == "" {
			t.Fatalf("the leak guard did not recognise %q", leaked)
		}
	}
	clean := `ts=1 role=exit event=close id=00 key=default outcome=closed`
	if found := admissionMaterialIn(clean); found != "" {
		t.Fatalf("the leak guard flagged a clean record with %q", found)
	}
}
