package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
)

func startJournalFixture(t *testing.T) (string, *net.UnixConn, func()) {
	t.Helper()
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
	return sock, conn, func() { _ = conn.Close() }
}

func dialJournalFixture(t *testing.T, sock string) net.Conn {
	t.Helper()
	var d net.Dialer
	conn, err := d.DialContext(context.Background(), "unixgram", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func readJournalDatagram(t *testing.T, conn *net.UnixConn) string {
	t.Helper()
	buf := make([]byte, 64*1024)
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	n, _, err := conn.ReadFromUnix(buf)
	if err != nil {
		t.Fatalf("no journal datagram: %v", err)
	}
	return string(buf[:n])
}

func TestJournalDatagramCarriesFieldsSeverityAndBinaryValue(t *testing.T) {
	line := string(journalDatagram(otelSeverityError, "hello", []journalField{
		{"EVENT", "test"},
		{"DETAIL", "a\nb"},
	}))
	for _, want := range []string{
		"PRIORITY=3\n",
		"SEVERITY_NUMBER=17\n",
		"SYSLOG_IDENTIFIER=otel-flightrecorder\n",
		"TOOL=otel-flightrecorder\n",
		"MESSAGE=hello\n",
		"EVENT=test\n",
	} {
		if !strings.Contains(line, want) {
			t.Errorf("datagram missing %q:\n%s", want, line)
		}
	}
	if strings.Contains(line, "DETAIL=a\nb") {
		t.Fatalf("newline field escaped text form:\n%q", line)
	}
	idx := strings.Index(line, "DETAIL\n")
	if idx < 0 {
		t.Fatalf("binary field header missing:\n%q", line)
	}
	sizeOff := idx + len("DETAIL\n")
	size := binary.LittleEndian.Uint64([]byte(line)[sizeOff : sizeOff+8])
	if int(size) != len("a\nb") {
		t.Fatalf("binary field size %d, want %d", size, len("a\nb"))
	}
}

func TestJournalFieldNameSanitizesAndAvoidsReserved(t *testing.T) {
	cases := map[string]string{
		"service.name":        "SERVICE_NAME",
		"http.request.method": "HTTP_REQUEST_METHOD",
		"123bad":              "ATTR_123BAD",
		"MESSAGE":             "ATTR_MESSAGE",
		"TRACE_ID":            "ATTR_TRACE_ID",
		"???":                 "ATTR",
	}
	for input, want := range cases {
		if got := journalFieldName(input); got != want {
			t.Errorf("journalFieldName(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestJournalStreamDetectionMatchesDeviceAndInode(t *testing.T) {
	path := filepath.Join(t.TempDir(), "stream")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	// Linux Stat_t is the only platform this static binary targets.
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		t.Skip("test requires syscall.Stat_t")
	}
	raw := fmt.Sprintf("%d:%d", st.Dev, st.Ino)
	if !journalStreamMatchesFor(raw, file) {
		t.Fatalf("matching JOURNAL_STREAM %q was not accepted", raw)
	}
	if journalStreamMatchesFor("0:0", file) {
		t.Fatal("mismatched JOURNAL_STREAM was accepted")
	}
	if journalStreamMatchesFor("not-a-pair", file) {
		t.Fatal("malformed JOURNAL_STREAM was accepted")
	}
}

func TestToolLoggerWritesJournaldAndFallsBackToStderr(t *testing.T) {
	sock, receiver, cleanup := startJournalFixture(t)
	defer cleanup()
	logger := &toolLogger{conn: dialJournalFixture(t, sock), fallback: &bytes.Buffer{}}
	logger.warn("warning text", journalField{"EVENT", "warn"})
	entry := readJournalDatagram(t, receiver)
	if !strings.Contains(entry, "PRIORITY=4\n") || !strings.Contains(entry, "SEVERITY_NUMBER=13\n") ||
		!strings.Contains(entry, "MESSAGE=warning text\n") || !strings.Contains(entry, "EVENT=warn\n") {
		t.Fatalf("unexpected journal entry:\n%s", entry)
	}
	var fallback bytes.Buffer
	logger.close()
	logger.fallback = &fallback
	logger.info("offline message")
	if !strings.Contains(fallback.String(), "offline message") {
		t.Fatalf("stderr fallback missing: %q", fallback.String())
	}
}

func TestEmitLogAndSpanMapToJournalFields(t *testing.T) {
	sock, receiver, cleanup := startJournalFixture(t)
	defer cleanup()
	logger := &toolLogger{conn: dialJournalFixture(t, sock), fallback: &bytes.Buffer{}}
	defer logger.close()
	tid := []byte(traceA)
	tid, _ = hex.DecodeString(string(tid))
	lr := &logspb.LogRecord{
		TraceId:        tid,
		SpanId:         []byte{1, 2, 3, 4, 5, 6, 7, 8},
		SeverityNumber: logspb.SeverityNumber_SEVERITY_NUMBER_WARN,
		Body:           anyString("model failed"),
		Attributes: []*commonpb.KeyValue{
			{Key: "http.request.method", Value: anyString("POST")},
			{Key: "count", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: 3}}},
		},
	}
	resource := &resourcepb.Resource{Attributes: []*commonpb.KeyValue{
		{Key: "service.name", Value: anyString("test-service")},
	}}
	logger.emitLog(resource, lr)
	entry := readJournalDatagram(t, receiver)
	for _, want := range []string{
		"PRIORITY=4\n", "SEVERITY_NUMBER=13\n",
		"MESSAGE=model failed\n", "SERVICE_NAME=test-service\n",
		"HTTP_REQUEST_METHOD=POST\n", "COUNT=3\n",
		"TRACE_ID=" + traceA + "\n", "SPAN_ID=0102030405060708\n",
	} {
		if !strings.Contains(entry, want) {
			t.Errorf("log entry missing %q:\n%s", want, entry)
		}
	}
	logger.emitSpan(resource, &tracepb.Span{
		TraceId: tid,
		SpanId:  []byte{1, 2, 3, 4, 5, 6, 7, 8},
		Name:    "chat",
		Status:  &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR},
	})
	spanEntry := readJournalDatagram(t, receiver)
	for _, want := range []string{
		"PRIORITY=3\n", "SEVERITY_NUMBER=17\n", "MESSAGE=chat\n", "EVENT=span\n",
	} {
		if !strings.Contains(spanEntry, want) {
			t.Errorf("span entry missing %q:\n%s", want, spanEntry)
		}
	}
}

func TestCaptureJSONLMirrorsToJournaldWithoutDuplicateStream(t *testing.T) {
	for _, mode := range []string{"quiet", "live"} {
		t.Run(mode, func(t *testing.T) {
			sock, receiver, cleanup := startJournalFixture(t)
			defer cleanup()
			logger := &toolLogger{conn: dialJournalFixture(t, sock), fallback: &bytes.Buffer{}}
			defer logger.close()
			var stream bytes.Buffer
			r := newRecorder(recorderConfig{
				mode:      mode,
				log:       logger,
				streamOut: func(b []byte) { stream.Write(b) },
			})
			capture, err := newJSONLCapture(r, []string{"script"})
			if err != nil {
				t.Fatal(err)
			}
			var fallback bytes.Buffer
			body := `{"msg":"captured-` + mode + `","severityNumber":9,"tool":"sh"}`
			capture.consume(strings.NewReader(body+"\nplain-"+mode+"\n"), &fallback)
			entry := readJournalDatagram(t, receiver)
			if !strings.Contains(entry, "MESSAGE=captured-"+mode+"\n") || !strings.Contains(entry, "SERVICE_NAME=sh\n") {
				t.Fatalf("capture record missing from journald:\n%s", entry)
			}
			if stream.Len() != 0 {
				t.Fatalf("capture record duplicated to stderr stream: %q", stream.String())
			}
			if fallback.String() != "plain-"+mode+"\n" {
				t.Fatalf("plain line fallback = %q", fallback.String())
			}
		})
	}
}

func TestLiveModeUsesJournaldInsteadOfNaiveStderr(t *testing.T) {
	sock, receiver, cleanup := startJournalFixture(t)
	defer cleanup()
	logger := &toolLogger{conn: dialJournalFixture(t, sock), fallback: &bytes.Buffer{}}
	defer logger.close()
	var stderrOutput bytes.Buffer
	r := newRecorder(recorderConfig{
		mode:      "live",
		log:       logger,
		streamOut: func(b []byte) { stderrOutput.Write(b) },
	})
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "live-to-journal"))
	entry := readJournalDatagram(t, receiver)
	if !strings.Contains(entry, "MESSAGE=live-to-journal\n") {
		t.Fatalf("live record missing from journald: %s", entry)
	}
	if stderrOutput.Len() != 0 {
		t.Fatalf("live record duplicated to stderr: %q", stderrOutput.String())
	}
}
