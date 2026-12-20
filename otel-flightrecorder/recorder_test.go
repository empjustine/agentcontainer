package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/protobuf/proto"
)

func logReq(traceID string, severity logspb.SeverityNumber, body string, attrs ...*commonpb.KeyValue) *collectlogs.ExportLogsServiceRequest {
	var tid []byte
	if traceID != "" {
		tid, _ = hex.DecodeString(traceID)
	}
	return &collectlogs.ExportLogsServiceRequest{
		ResourceLogs: []*logspb.ResourceLogs{{
			ScopeLogs: []*logspb.ScopeLogs{{
				LogRecords: []*logspb.LogRecord{{
					TimeUnixNano:   uint64(time.Now().UnixNano()),
					TraceId:        tid,
					SeverityNumber: severity,
					Body:           &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: body}},
					Attributes:     attrs,
				}},
			}},
		}},
	}
}

const traceA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const traceB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

func newTestRecorder(t *testing.T, perSlot int) (*Recorder, string) {
	t.Helper()
	dir := t.TempDir()
	r := newRecorder(recorderConfig{
		maxSlots:    4,
		perSlot:     perSlot,
		dumpDir:     dir,
		dumpToFile:  true,
		keepDumps:   5,
		writeBudget: 2 * time.Second,
		mode:        "quiet",
		streamOut:   func([]byte) {},
	})
	return r, dir
}

func TestRingKeepsTailPerSlotAndFairShare(t *testing.T) {
	r, _ := newTestRecorder(t, 2)
	for i := range 5 {
		_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, fmt.Sprintf("a-%d", i)))
	}
	for i := range 2 {
		_, _ = r.exportLogs(context.Background(), logReq(traceB, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, fmt.Sprintf("b-%d", i)))
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	sa := r.byID[traceA]
	sb := r.byID[traceB]
	if sa == nil || sb == nil {
		t.Fatalf("slots missing: a=%v b=%v", sa, sb)
	}
	if len(sa.entries) != 2 || sa.dropped != 3 {
		t.Fatalf("slot a kept=%d dropped=%d, want 2/3", len(sa.entries), sa.dropped)
	}
	if !strings.Contains(stringEntryBody(t, sa.entries[0]), "a-3") || !strings.Contains(stringEntryBody(t, sa.entries[1]), "a-4") {
		t.Fatalf("slot a did not keep the tail")
	}
	if len(sb.entries) != 2 || sb.dropped != 0 {
		t.Fatalf("slot b was not given its fair share: kept=%d dropped=%d", len(sb.entries), sb.dropped)
	}
}

func stringEntryBody(t *testing.T, e ringEntry) string {
	t.Helper()
	var req collectlogs.ExportLogsServiceRequest
	if err := proto.Unmarshal(e.payload, &req); err != nil {
		t.Fatal(err)
	}
	return req.GetResourceLogs()[0].GetScopeLogs()[0].GetLogRecords()[0].GetBody().GetStringValue()
}

func TestWarningDumpsOnlyItsSlotAndPrunes(t *testing.T) {
	r, _ := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "a-info"))
	_, _ = r.exportLogs(context.Background(), logReq(traceB, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "b-info"))
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_WARN, "a-warn"))

	files, _ := filepath.Glob(filepath.Join(r.cfg.dumpDir, "*.otlp.jsonl"))
	if len(files) != 1 {
		t.Fatalf("want one warning dump, got %v", files)
	}
	h, err := parseHeader(files[0])
	if err != nil {
		t.Fatal(err)
	}
	if h["recorder.trigger"] != "warning" || h["recorder.scope"] != "id" || h["recorder.truncated"] != "false" {
		t.Fatalf("unexpected header: %v", h)
	}
	if h["recorder.slot."+traceA+".kept"] != "2" || h["recorder.slot."+traceA+".dropped"] != "0" {
		t.Fatalf("slot stats wrong: %v", h)
	}
	lines, _ := readDumpLines(files[0])
	if len(lines) != 3 {
		t.Fatalf("want header + 2 records, got %d lines", len(lines))
	}
	raw := string(lines[1]) + string(lines[2])
	if !strings.Contains(raw, "a-info") || !strings.Contains(raw, "a-warn") || strings.Contains(raw, "b-info") {
		t.Fatalf("scoped projection leaked another slot or dropped evidence: %s", raw)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.byID[traceA].entries) != 0 {
		t.Fatalf("dumped slot was not pruned")
	}
	if len(r.byID[traceB].entries) != 1 {
		t.Fatalf("other slot was pruned or lost")
	}
}

func TestGlobalWarningBandDropsTraceChatter(t *testing.T) {
	r, _ := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq("", logspb.SeverityNumber_SEVERITY_NUMBER_TRACE, "global-trace"))
	_, _ = r.exportLogs(context.Background(), logReq("", logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "global-info"))
	_, _ = r.exportLogs(context.Background(), logReq("", logspb.SeverityNumber_SEVERITY_NUMBER_WARN, "global-warn"))
	files, _ := filepath.Glob(filepath.Join(r.cfg.dumpDir, "*.otlp.jsonl"))
	if len(files) != 1 {
		t.Fatalf("want one dump, got %v", files)
	}
	lines, _ := readDumpLines(files[0])
	if len(lines) != 3 {
		t.Fatalf("global warning band should keep header + info + warn: %d lines", len(lines))
	}
	raw := string(lines[1]) + string(lines[2])
	if strings.Contains(raw, "global-trace") || !strings.Contains(raw, "global-info") || !strings.Contains(raw, "global-warn") {
		t.Fatalf("wrong records kept in global band: %s", raw)
	}
}

func TestAppDeclaredFaultUsesItsBandAndSpansCountAsErrors(t *testing.T) {
	r, _ := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_DEBUG, "debug-before"))
	attrs := []*commonpb.KeyValue{
		{Key: "recorder.dump", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: "id"}}},
		{Key: "recorder.keep_min", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: 0}}},
		{Key: "recorder.keep_max", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: 13}}},
	}
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "fault", attrs...))
	files, _ := filepath.Glob(filepath.Join(r.cfg.dumpDir, "*.otlp.jsonl"))
	if len(files) != 1 {
		t.Fatalf("want one app-fault dump, got %v", files)
	}
	h, _ := parseHeader(files[0])
	if h["recorder.trigger"] != "app-fault" || h["recorder.keep_max"] != "13" {
		t.Fatalf("bad app fault header: %v", h)
	}
	// A span with ERROR status triggers the severity rule (>=13) too.
	var tid []byte
	tid, _ = hex.DecodeString(traceB)
	_, _ = r.exportTraces(context.Background(), &collecttrace.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{{
					TraceId: tid,
					SpanId:  []byte{1, 2, 3, 4, 5, 6, 7, 8},
					Name:    "failing",
					Status:  &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR},
				}},
			}},
		}},
	})
	files, _ = filepath.Glob(filepath.Join(r.cfg.dumpDir, "*.otlp.jsonl"))
	if len(files) != 2 {
		t.Fatalf("error span should trigger a dump, got %v", files)
	}
}

func TestLiveModeRelaysOTLPJSON(t *testing.T) {
	var stream bytes.Buffer
	r := newRecorder(recorderConfig{mode: "live", streamOut: func(b []byte) { stream.Write(b) }})
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "live-line"))
	if !strings.Contains(stream.String(), `"resourceLogs"`) || !strings.Contains(stream.String(), "live-line") {
		t.Fatalf("live stream is not OTLP JSON: %q", stream.String())
	}
}

func TestCleanRunDiscardLeavesNoDump(t *testing.T) {
	r, dir := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "clean"))
	r.Discard()
	files, _ := filepath.Glob(filepath.Join(dir, "*.otlp.jsonl"))
	if len(files) != 0 {
		t.Fatalf("clean discard wrote a dump: %v", files)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.byID) != 0 || len(r.global.entries) != 0 {
		t.Fatalf("discard left records behind")
	}
}

func TestDumpRotationKeepsMostRecent(t *testing.T) {
	r, dir := newTestRecorder(t, 4)
	r.cfg.keepDumps = 2
	for i := range 4 {
		_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_WARN, fmt.Sprintf("w%d", i)))
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.otlp.jsonl"))
	if len(files) != 2 {
		t.Fatalf("rotation kept %d files, want 2: %v", len(files), files)
	}
}

func startRecorderServer(t *testing.T, r *Recorder) (string, func()) {
	t.Helper()
	dir := t.TempDir()
	sock := filepath.Join(dir, "otlp.sock")
	var lc net.ListenConfig
	lis, err := lc.Listen(context.Background(), "unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := grpc.NewServer()
	collectlogs.RegisterLogsServiceServer(srv, logService{r: r})
	collecttrace.RegisterTraceServiceServer(srv, traceService{r: r})
	go func() { _ = srv.Serve(lis) }()
	return sock, srv.Stop
}

func dialOTLP(t *testing.T, sock string) (*grpc.ClientConn, error) {
	_ = t
	return grpc.NewClient("passthrough:///recorder",
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		}),
	)
}

func TestOTLPWireRoundTripDumpIsJQReadable(t *testing.T) {
	r, dir := newTestRecorder(t, 4)
	sock, stop := startRecorderServer(t, r)
	defer stop()
	conn, err := dialOTLP(t, sock)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	client := collectlogs.NewLogsServiceClient(conn)
	if _, err := client.Export(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_WARN, "wire-warn")); err != nil {
		t.Fatal(err)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.otlp.jsonl"))
	if len(files) != 1 {
		t.Fatalf("want one dump, got %v", files)
	}
	raw, _ := os.ReadFile(files[0])
	if !strings.Contains(string(raw), `"resourceLogs"`) || !strings.Contains(string(raw), "wire-warn") {
		t.Fatalf("dump is not OTLP JSON: %s", raw)
	}
}

// --- supervisor integration ------------------------------------------------

func TestMain(m *testing.M) {
	os.Exit(m.Run())
}

func TestHelperChild(_ *testing.T) {
	mode := os.Getenv("OTFR_HELPER")
	if mode == "capture" {
		fmt.Fprintln(os.Stdout, `{"msg":"capture-stdout","ts":1700000000000,"severityNumber":9,"tool":"capture-helper","answer":7}`)
		fmt.Fprintln(os.Stderr, `{"msg":"capture-stderr","ts":1700000000001,"severityNumber":9,"tool":"capture-helper","ok":true}`)
		fmt.Fprintln(os.Stdout, "plain-stdout-line")
		fmt.Fprintln(os.Stderr, "plain-stderr-line")
		os.Exit(5)
	}
	if mode == "" {
		return
	}
	os.Exit(childRun(mode))
}

func childRun(mode string) int {
	endpoint := os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT")
	sock := strings.TrimPrefix(endpoint, "unix://")
	conn, err := grpc.NewClient("passthrough:///recorder",
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		}),
	)
	if err != nil {
		return 90
	}
	logs := collectlogs.NewLogsServiceClient(conn)
	traces := collecttrace.NewTraceServiceClient(conn)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	switch mode {
	case "fail":
		_, _ = logs.Export(ctx, logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "child-info"))
		var tid []byte
		tid, _ = hex.DecodeString(traceA)
		_, _ = traces.Export(ctx, &collecttrace.ExportTraceServiceRequest{
			ResourceSpans: []*tracepb.ResourceSpans{{
				ScopeSpans: []*tracepb.ScopeSpans{{
					Spans: []*tracepb.Span{{TraceId: tid, SpanId: []byte{1, 2, 3, 4, 5, 6, 7, 8}, Name: "child-span"}},
				}},
			}},
		})
	case "warn":
		_, _ = logs.Export(ctx, logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_WARN, "child-warn"))
	case "clean":
		_, _ = logs.Export(ctx, logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "child-clean"))
	}
	cancel()
	_ = conn.Close()
	switch mode {
	case "fail":
		return 7
	case "warn", "clean":
		return 0
	}
	return 91
}

func TestSupervisorDumpsOnChildFailureAndDiscardsOnCleanExit(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("OTFR_HELPER", "fail")
	code := run([]string{"--exec", "--dump-dir", dir, "--mode", "quiet", "--", os.Args[0], "-test.run=^TestHelperChild$"})
	if code != 7 {
		t.Fatalf("child exit code = %d, want 7", code)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.otlp.jsonl"))
	if len(files) != 1 {
		t.Fatalf("want failure dump, got %v", files)
	}
	raw, _ := os.ReadFile(files[0])
	if !strings.Contains(string(raw), "child-info") || !strings.Contains(string(raw), "child-span") {
		t.Fatalf("failure dump lost evidence: %s", raw)
	}
	cleanDir := t.TempDir()
	t.Setenv("OTFR_HELPER", "clean")
	if code := run([]string{"--exec", "--dump-dir", cleanDir, "--mode", "quiet", "--", os.Args[0], "-test.run=^TestHelperChild$"}); code != 0 {
		t.Fatalf("clean child exit = %d", code)
	}
	files, _ = filepath.Glob(filepath.Join(cleanDir, "*.otlp.jsonl"))
	if len(files) != 0 {
		t.Fatalf("clean run wrote a dump: %v", files)
	}
}

func TestSupervisorWarningTriggerDuringRun(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("OTFR_HELPER", "warn")
	if code := run([]string{"--exec", "--dump-dir", dir, "--mode", "quiet", "--", os.Args[0], "-test.run=^TestHelperChild$"}); code != 0 {
		t.Fatalf("warning child exit = %d", code)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.otlp.jsonl"))
	if len(files) != 1 {
		t.Fatalf("want warning dump, got %v", files)
	}
	h, err := parseHeader(files[0])
	if err != nil {
		t.Fatal(err)
	}
	if h["recorder.trigger"] != "warning" {
		t.Fatalf("warning trigger missing: %v", h)
	}
}

func TestChildEnvReplacesExistingExporterEndpoint(t *testing.T) {
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://old.example:4317")
	env := childEnv("/tmp/test.sock", "")
	found := false
	for _, kv := range env {
		if strings.HasPrefix(kv, "OTEL_EXPORTER_OTLP_ENDPOINT=") {
			if kv != "OTEL_EXPORTER_OTLP_ENDPOINT=unix:///tmp/test.sock" {
				t.Fatalf("endpoint not replaced: %s", kv)
			}
			found = true
		}
		if kv == "OTEL_EXPORTER_OTLP_ENDPOINT=http://old.example:4317" {
			t.Fatal("old endpoint survived")
		}
	}
	if !found {
		t.Fatal("endpoint missing")
	}
}
