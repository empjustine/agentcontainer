package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	sdklog "go.opentelemetry.io/otel/sdk/log"
	oteltrace "go.opentelemetry.io/otel/trace"
)

// captureLogExporter is the first-step proof that the estige sink bridges to
// OTel logs with the active trace/span context attached.
type captureLogExporter struct {
	mu   sync.Mutex
	recs []sdklog.Record
}

func (e *captureLogExporter) Export(_ context.Context, records []sdklog.Record) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, r := range records {
		e.recs = append(e.recs, r.Clone())
	}
	return nil
}

func (e *captureLogExporter) Shutdown(context.Context) error   { return nil }
func (e *captureLogExporter) ForceFlush(context.Context) error { return nil }

func TestAccessRecordCarriesActiveSpanIDsAndOtelSinkJoinsThem(t *testing.T) {
	var buf strings.Builder
	restore := captureTo(&buf)
	defer restore()

	tid, _ := decodeTraceID(strings.Repeat("ab", 16))
	sid, _ := decodeSpanID(strings.Repeat("cd", 8))
	sc := oteltrace.NewSpanContext(oteltrace.SpanContextConfig{
		TraceID:    oteltrace.TraceID(tid),
		SpanID:     oteltrace.SpanID(sid),
		TraceFlags: oteltrace.FlagsSampled,
	})
	req := newTestRequestWithSpan(sc)
	logAccess(req, 200, 10, time.Now())

	line := buf.String()
	if !strings.Contains(line, "trace_id="+strings.Repeat("ab", 16)) ||
		!strings.Contains(line, "span_id="+strings.Repeat("cd", 8)) {
		t.Fatalf("access line lacks span correlation: %s", line)
	}

	// The same fields reach the OTel log record through the sink.
	exp := &captureLogExporter{}
	lp := sdklog.NewLoggerProvider(sdklog.WithProcessor(sdklog.NewSimpleProcessor(exp)))
	t.Cleanup(func() { _ = lp.Shutdown(context.Background()) })
	inner := sinkFunc(func(severity, string, []journalField) {})
	s := &otelSink{inner: inner, logger: lp.Logger("estige")}
	s.emit(sevInfo, "hello", []journalField{
		{"EVENT", "request"},
		{"TRACE_ID", strings.Repeat("ab", 16)},
		{"SPAN_ID", strings.Repeat("cd", 8)},
	})
	if err := lp.ForceFlush(context.Background()); err != nil {
		t.Fatal(err)
	}
	exp.mu.Lock()
	defer exp.mu.Unlock()
	if len(exp.recs) != 1 {
		t.Fatalf("want one OTel log record, got %d", len(exp.recs))
	}
	if exp.recs[0].TraceID().String() != strings.Repeat("ab", 16) ||
		exp.recs[0].SpanID().String() != strings.Repeat("cd", 8) {
		t.Fatalf("OTel log record lost its trace context: %s/%s", exp.recs[0].TraceID(), exp.recs[0].SpanID())
	}
}

func TestInitOTelIsNoopWithoutEndpoint(t *testing.T) {
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
	t.Setenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
	prev := activeSink
	initOTel(context.Background(), roleExit)
	if activeSink != prev {
		t.Fatal("initOTel replaced the sink with no endpoint configured")
	}
	if instrumentHandler("op", httpHandlerStub{}) == nil {
		t.Fatal("handler wrapper returned nil")
	}
}

type httpHandlerStub struct{}

func (httpHandlerStub) ServeHTTP(http.ResponseWriter, *http.Request) {}

func newTestRequestWithSpan(sc oteltrace.SpanContext) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/vpn", nil)
	return r.WithContext(oteltrace.ContextWithSpanContext(r.Context(), sc))
}
