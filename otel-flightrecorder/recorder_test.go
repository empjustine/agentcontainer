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
	"sync"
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

type dumpCapture struct {
	mu    sync.Mutex
	lines []string
}

func (d *dumpCapture) out(b []byte) {
	d.mu.Lock()
	d.lines = append(d.lines, string(b))
	d.mu.Unlock()
}

func (d *dumpCapture) lineStrings() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]string, len(d.lines))
	for i, line := range d.lines {
		out[i] = strings.TrimSuffix(line, "\n")
	}
	return out
}

func (d *dumpCapture) text() string {
	return strings.Join(d.lineStrings(), "\n") + "\n"
}

func (d *dumpCapture) dumpCount() int {
	n := 0
	for _, line := range d.lineStrings() {
		if strings.Contains(line, `"recorder.trigger"`) {
			n++
		}
	}
	return n
}

func newTestRecorder(t *testing.T, perSlot int) (*Recorder, *dumpCapture) {
	t.Helper()
	sink := &dumpCapture{}
	r := newRecorder(recorderConfig{
		maxSlots:  4,
		perSlot:   perSlot,
		mode:      "quiet",
		streamOut: sink.out,
	})
	return r, sink
}

func headerFromText(t *testing.T, text string) map[string]string {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(text), "\n")
	if len(lines) == 0 {
		t.Fatal("empty dump text")
	}
	path := filepath.Join(t.TempDir(), "dump.otlp.jsonl")
	if err := os.WriteFile(path, []byte(lines[0]+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h, err := parseHeader(path)
	if err != nil {
		t.Fatalf("dump header is not OTLP JSON: %v", err)
	}
	return h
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
	r, sink := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "a-info"))
	_, _ = r.exportLogs(context.Background(), logReq(traceB, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "b-info"))
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_WARN, "a-warn"))

	lines := sink.lineStrings()
	if len(lines) != 3 {
		t.Fatalf("want one header + 2 records on the stream, got %v", lines)
	}
	h := headerFromText(t, lines[0])
	if h["recorder.trigger"] != "warning" || h["recorder.scope"] != "id" {
		t.Fatalf("unexpected header: %v", h)
	}
	if h["recorder.slot."+traceA+".kept"] != "2" || h["recorder.slot."+traceA+".dropped"] != "0" {
		t.Fatalf("slot stats wrong: %v", h)
	}
	raw := lines[1] + lines[2]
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
	r, sink := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq("", logspb.SeverityNumber_SEVERITY_NUMBER_TRACE, "global-trace"))
	_, _ = r.exportLogs(context.Background(), logReq("", logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "global-info"))
	_, _ = r.exportLogs(context.Background(), logReq("", logspb.SeverityNumber_SEVERITY_NUMBER_WARN, "global-warn"))
	lines := sink.lineStrings()
	if len(lines) != 3 {
		t.Fatalf("global warning band should keep header + info + warn: %v", lines)
	}
	raw := lines[1] + lines[2]
	if strings.Contains(raw, "global-trace") || !strings.Contains(raw, "global-info") || !strings.Contains(raw, "global-warn") {
		t.Fatalf("wrong records kept in global band: %s", raw)
	}
}

func TestAppDeclaredFaultUsesItsBandAndSpansCountAsErrors(t *testing.T) {
	r, sink := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_DEBUG, "debug-before"))
	attrs := []*commonpb.KeyValue{
		{Key: "recorder.dump", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: "id"}}},
		{Key: "recorder.keep_min", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: 0}}},
		{Key: "recorder.keep_max", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: 13}}},
	}
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "fault", attrs...))
	if sink.dumpCount() != 1 {
		t.Fatalf("want one app-fault dump, got %d", sink.dumpCount())
	}
	h := headerFromText(t, sink.text())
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
	if sink.dumpCount() != 2 {
		t.Fatalf("error span should trigger a second dump, got %d", sink.dumpCount())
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
	r, sink := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "clean"))
	r.Discard()
	if got := sink.lineStrings(); len(got) != 0 {
		t.Fatalf("clean discard wrote a dump: %v", got)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.byID) != 0 || len(r.global.entries) != 0 {
		t.Fatalf("discard left records behind")
	}
}

func TestRepeatedDumpsStayOnStderrStream(t *testing.T) {
	r, sink := newTestRecorder(t, 4)
	for i := range 4 {
		_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_WARN, fmt.Sprintf("w%d", i)))
	}
	if got := sink.dumpCount(); got != 4 {
		t.Fatalf("want 4 stream dumps, got %d", got)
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
	r, sink := newTestRecorder(t, 4)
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
	raw := sink.text()
	if !strings.Contains(raw, `"resourceLogs"`) || !strings.Contains(raw, "wire-warn") {
		t.Fatalf("dump is not OTLP JSON: %s", raw)
	}
}

func TestDumpTriggersDuringActiveDumpCoalesceIntoNextGeneration(t *testing.T) {
	var mu sync.Mutex
	var lines []string
	started := make(chan struct{})
	release := make(chan struct{})
	var once sync.Once
	r := newRecorder(recorderConfig{
		mode: "quiet",
		streamOut: func(b []byte) {
			mu.Lock()
			lines = append(lines, string(b))
			mu.Unlock()
			once.Do(func() {
				close(started)
				<-release
			})
		},
	})
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "tail-a"))

	row := func(reason string) trigger {
		row := triggerRow("child-failure")
		row.reason = reason
		return row
	}
	firstDone := make(chan struct{})
	go func() {
		defer close(firstDone)
		r.Dump(row("gen1"))
	}()
	<-started

	waitPending := func(reason string) {
		deadline := time.Now().Add(2 * time.Second)
		for {
			r.dumpMu.Lock()
			pending := r.pending
			ready := pending != nil && pending.trigger.reason == reason
			r.dumpMu.Unlock()
			if ready {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("overlapping trigger %s did not queue", reason)
			}
			time.Sleep(time.Millisecond)
		}
	}
	secondDone := make(chan struct{})
	thirdDone := make(chan struct{})
	go func() {
		defer close(secondDone)
		r.Dump(row("gen2"))
	}()
	waitPending("gen2")
	go func() {
		defer close(thirdDone)
		r.Dump(row("gen3"))
	}()
	waitPending("gen3")
	close(release)
	for name, done := range map[string]chan struct{}{"first": firstDone, "second": secondDone, "third": thirdDone} {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("%s dump did not finish", name)
		}
	}

	mu.Lock()
	got := append([]string(nil), lines...)
	mu.Unlock()
	headers := 0
	tailCopies := 0
	var reasons []string
	for _, line := range got {
		if strings.Contains(line, `"recorder.trigger"`) {
			headers++
			switch {
			case strings.Contains(line, `"gen1"`):
				reasons = append(reasons, "gen1")
			case strings.Contains(line, `"gen3"`):
				reasons = append(reasons, "gen3")
			default:
				reasons = append(reasons, "other")
			}
		}
		if strings.Contains(line, "tail-a") {
			tailCopies++
		}
	}
	if headers != 2 {
		t.Fatalf("want 2 dump generations, got %d headers in %q", headers, got)
	}
	if len(reasons) != 2 || reasons[0] != "gen1" || reasons[1] != "gen3" {
		t.Fatalf("coalesced generation triggers = %v, want [gen1 gen3]", reasons)
	}
	if tailCopies != 1 {
		t.Fatalf("tail re-printed %d times across generations", tailCopies)
	}
}

func TestSpanEventRecorderDumpTriggersScopedDump(t *testing.T) {
	r, sink := newTestRecorder(t, 4)
	_, _ = r.exportLogs(context.Background(), logReq(traceA, logspb.SeverityNumber_SEVERITY_NUMBER_INFO, "before-span"))
	var tid []byte
	tid, _ = hex.DecodeString(traceA)
	_, _ = r.exportTraces(context.Background(), &collecttrace.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			ScopeSpans: []*tracepb.ScopeSpans{{
				Spans: []*tracepb.Span{{
					TraceId: tid,
					SpanId:  []byte{1, 2, 3, 4, 5, 6, 7, 8},
					Name:    "span-with-event",
					Events: []*tracepb.Span_Event{{
						Name: "fault",
						Attributes: []*commonpb.KeyValue{
							{Key: "recorder.dump", Value: anyString("id")},
						},
					}},
				}},
			}},
		}},
	})
	lines := sink.lineStrings()
	if len(lines) != 3 {
		t.Fatalf("want header + log + span on the stream, got %v", lines)
	}
	h := headerFromText(t, lines[0])
	if h["recorder.trigger"] != reasonAppFault || h["recorder.scope"] != scopeID {
		t.Fatalf("unexpected header: %v", h)
	}
	raw := strings.Join(lines[1:], "\n")
	if !strings.Contains(raw, "before-span") || !strings.Contains(raw, "span-with-event") {
		t.Fatalf("scoped span-event dump lost evidence: %s", raw)
	}
	r.mu.Lock()
	entries := len(r.byID[traceA].entries)
	r.mu.Unlock()
	if entries != 0 {
		t.Fatalf("dumped trace slot was not pruned: %d entries left", entries)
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

func runCapturingStderr(t *testing.T, args []string) (int, string) {
	t.Helper()
	file, err := os.CreateTemp(t.TempDir(), "stderr")
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stderr
	os.Stderr = file
	defer func() { os.Stderr = old }()
	code := run(args)
	_ = file.Close()
	raw, err := os.ReadFile(file.Name())
	if err != nil {
		t.Fatal(err)
	}
	return code, string(raw)
}

func TestSupervisorDumpsOnChildFailureAndDiscardsOnCleanExit(t *testing.T) {
	t.Setenv("OTFR_HELPER", "fail")
	code, out := runCapturingStderr(t, []string{"--exec", "--mode", "quiet", "--", os.Args[0], "-test.run=^TestHelperChild$"})
	if code != 7 {
		t.Fatalf("child exit code = %d, want 7", code)
	}
	if !strings.Contains(out, "child-info") || !strings.Contains(out, "child-span") {
		t.Fatalf("failure dump lost evidence: %s", out)
	}
	t.Setenv("OTFR_HELPER", "clean")
	if code, out := runCapturingStderr(t, []string{"--exec", "--mode", "quiet", "--", os.Args[0], "-test.run=^TestHelperChild$"}); code != 0 {
		t.Fatalf("clean child exit = %d", code)
	} else if out != "" {
		t.Fatalf("clean run wrote a dump: %q", out)
	}
}

func TestSupervisorWarningTriggerDuringRun(t *testing.T) {
	t.Setenv("OTFR_HELPER", "warn")
	code, out := runCapturingStderr(t, []string{"--exec", "--mode", "quiet", "--", os.Args[0], "-test.run=^TestHelperChild$"})
	if code != 0 {
		t.Fatalf("warning child exit = %d", code)
	}
	if !strings.Contains(out, `"recorder.trigger"`) {
		t.Fatalf("warning dump missing from stderr: %s", out)
	}
	h := headerFromText(t, out)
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
