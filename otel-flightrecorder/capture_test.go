package main

import (
	"bytes"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	"google.golang.org/protobuf/proto"
)

func TestCaptureJSONLParsesD151AndPassesUnknownLines(t *testing.T) {
	r := newRecorder(recorderConfig{mode: "quiet", streamOut: func([]byte) {}})
	capture, err := newJSONLCapture(r, []string{"script"})
	if err != nil {
		t.Fatal(err)
	}
	input := `{"msg":"captured","ts":1700000000123,"severityNumber":9,"tool":"sh","answer":42,"ok":true,"nested":{"b":2,"a":1},"trace_id":"` + traceA + `","span_id":"0102030405060708"}` + "\nplain line\n"
	var fallback bytes.Buffer
	capture.consume(strings.NewReader(input), &fallback)
	if fallback.String() != "plain line\n" {
		t.Fatalf("fallback = %q, want only the non-JSON line", fallback.String())
	}
	r.mu.Lock()
	slot := r.byID[traceA]
	r.mu.Unlock()
	if slot == nil || len(slot.entries) != 1 {
		t.Fatalf("captured log did not enter the run trace: %+v", slot)
	}
	var req collectlogs.ExportLogsServiceRequest
	if err := proto.Unmarshal(slot.entries[0].payload, &req); err != nil {
		t.Fatal(err)
	}
	rl := req.GetResourceLogs()[0]
	if got := attrStringValue(rl.GetResource().GetAttributes(), "service.name"); got != "sh" {
		t.Fatalf("resource service.name = %q, want sh", got)
	}
	lr := rl.GetScopeLogs()[0].GetLogRecords()[0]
	if lr.GetBody().GetStringValue() != "captured" {
		t.Fatalf("body = %q", lr.GetBody().GetStringValue())
	}
	if lr.GetSeverityNumber() != logspb.SeverityNumber_SEVERITY_NUMBER_INFO {
		t.Fatalf("severity = %v", lr.GetSeverityNumber())
	}
	if lr.GetTimeUnixNano() != 1700000000123*1_000_000 {
		t.Fatalf("time = %d", lr.GetTimeUnixNano())
	}
	if hex.EncodeToString(lr.GetTraceId()) != traceA || hex.EncodeToString(lr.GetSpanId()) != "0102030405060708" {
		t.Fatalf("trace/span not attached: %x/%x", lr.GetTraceId(), lr.GetSpanId())
	}
	if got := attrIntValue(lr.GetAttributes(), "answer"); got != 42 {
		t.Fatalf("answer attribute = %d", got)
	}
	if got := attrBoolValue(lr.GetAttributes(), "ok"); !got {
		t.Fatalf("ok attribute missing")
	}
	nested := attrValue(lr.GetAttributes(), "nested").GetKvlistValue()
	if nested == nil || len(nested.GetValues()) != 2 || nested.GetValues()[0].GetKey() != "a" {
		t.Fatalf("nested object not converted/sorted: %+v", nested)
	}
}

func TestCaptureAssignsRunTraceWhenRecordHasNone(t *testing.T) {
	r := newRecorder(recorderConfig{mode: "quiet", streamOut: func([]byte) {}})
	capture, err := newJSONLCapture(r, []string{"script"})
	if err != nil {
		t.Fatal(err)
	}
	var fallback bytes.Buffer
	capture.consume(strings.NewReader(`{"msg":"no trace"}`+"\n"), &fallback)
	rid := hex.EncodeToString(capture.traceID)
	r.mu.Lock()
	slot := r.byID[rid]
	r.mu.Unlock()
	if slot == nil || len(slot.entries) != 1 {
		t.Fatalf("record did not use the supervisor's trace id")
	}
	var req collectlogs.ExportLogsServiceRequest
	if err := proto.Unmarshal(slot.entries[0].payload, &req); err != nil {
		t.Fatal(err)
	}
	lr := req.GetResourceLogs()[0].GetScopeLogs()[0].GetLogRecords()[0]
	if hex.EncodeToString(lr.GetTraceId()) != rid || hex.EncodeToString(lr.GetSpanId()) != hex.EncodeToString(capture.spanID) {
		t.Fatalf("missing run trace context")
	}
	if got := attrStringValue(req.GetResourceLogs()[0].GetResource().GetAttributes(), "service.name"); got != capturedService {
		t.Fatalf("service.name = %q, want %q", got, capturedService)
	}
}

func TestSupervisorCaptureJSONLRecordsLogsAndPassesPlainLines(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("OTFR_HELPER", "capture")
	oldOut, oldErr := os.Stdout, os.Stderr
	devNull, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout, os.Stderr = devNull, devNull
	code := run([]string{"--exec", "--capture-jsonl", "--dump-dir", dir, "--mode", "quiet", "--", os.Args[0], "-test.run=^TestHelperChild$"})
	os.Stdout, os.Stderr = oldOut, oldErr
	_ = devNull.Close()
	if code != 5 {
		t.Fatalf("child exit code = %d, want 5", code)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "*.otlp.jsonl"))
	if len(files) != 1 {
		t.Fatalf("want one failure dump, got %v", files)
	}
	raw, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for _, want := range []string{"capture-stdout", "capture-stderr", "child", "process.exit.code"} {
		if !strings.Contains(text, want) {
			t.Fatalf("dump missing %q: %s", want, text)
		}
	}
	for _, unwanted := range []string{"plain-stdout-line", "plain-stderr-line"} {
		if strings.Contains(text, unwanted) {
			t.Fatalf("plain line %q entered the OTLP ring", unwanted)
		}
	}
}

func attrValue(attrs []*commonpb.KeyValue, key string) *commonpb.AnyValue {
	for _, kv := range attrs {
		if kv.GetKey() == key {
			return kv.GetValue()
		}
	}
	return &commonpb.AnyValue{}
}

func attrStringValue(attrs []*commonpb.KeyValue, key string) string {
	return attrValue(attrs, key).GetStringValue()
}

func attrIntValue(attrs []*commonpb.KeyValue, key string) int64 {
	return attrValue(attrs, key).GetIntValue()
}

func attrBoolValue(attrs []*commonpb.KeyValue, key string) bool {
	return attrValue(attrs, key).GetBoolValue()
}

func TestRecordSpanUsesRunTrace(t *testing.T) {
	r := newRecorder(recorderConfig{mode: "quiet", streamOut: func([]byte) {}})
	capture, err := newJSONLCapture(r, []string{"cmd", "arg"})
	if err != nil {
		t.Fatal(err)
	}
	capture.recordSpan(time.Now().Add(-time.Second), 2)
	r.mu.Lock()
	slot := r.byID[hex.EncodeToString(capture.traceID)]
	r.mu.Unlock()
	if slot == nil || len(slot.entries) != 1 {
		t.Fatalf("root span missing from run trace")
	}
}
