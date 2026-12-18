// otel.go — the first OTel slice for estige (docs/d151, d155, d157).
//
// WHY opt-in by environment: the tunnel's zero-dependency normal path and its
// offline tests must not create an exporter or a network dial. When
// OTEL_EXPORTER_OTLP_ENDPOINT is set (for example by otel-flightrecorder's
// supervisor), traces, logs and metrics go to OTLP/gRPC while the stream and
// journal sinks keep writing the exact d151/d155 records they always did.
package main

import (
	"context"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploggrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetricgrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	otellog "go.opentelemetry.io/otel/log"
	otelmetric "go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/propagation"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.40.0"
	oteltrace "go.opentelemetry.io/otel/trace"
)

var (
	otelActive      atomic.Bool
	otelShutdownFn  func(context.Context) error
	otelShutdownMux sync.Mutex
	otelRequests    otelmetric.Int64Counter
	otelDuration    otelmetric.Float64Histogram
)

// initOTel installs OTLP trace/log/metric providers when an endpoint is
// configured. A broken exporter is a warning, never a reason to fail the
// tunnel (d155's "logging cannot fail the daemon" applied to telemetry).
func initOTel(ctx context.Context, role string) {
	if os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT") == "" &&
		os.Getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") == "" {
		return
	}
	attrs := []attribute.KeyValue{semconv.ServiceName("estige")}
	if role != "" {
		attrs = append(attrs, attribute.String("estige.role", role))
	}
	res, err := resource.New(ctx, resource.WithFromEnv(), resource.WithTelemetrySDK(), resource.WithAttributes(attrs...))
	if err != nil {
		logLine(sevWarn, "[estige] otel resource: %v", err)
		return
	}
	traceExp, err := otlptracegrpc.New(ctx)
	if err != nil {
		logLine(sevWarn, "[estige] otel trace exporter: %v", err)
		return
	}
	logExp, err := otlploggrpc.New(ctx)
	if err != nil {
		logLine(sevWarn, "[estige] otel log exporter: %v", err)
		return
	}
	metricExp, err := otlpmetricgrpc.New(ctx)
	if err != nil {
		logLine(sevWarn, "[estige] otel metric exporter: %v", err)
		return
	}
	tp := sdktrace.NewTracerProvider(sdktrace.WithBatcher(traceExp), sdktrace.WithResource(res))
	lp := sdklog.NewLoggerProvider(sdklog.WithProcessor(sdklog.NewBatchProcessor(logExp)), sdklog.WithResource(res))
	mp := sdkmetric.NewMeterProvider(sdkmetric.WithReader(sdkmetric.NewPeriodicReader(metricExp)), sdkmetric.WithResource(res))
	otel.SetTracerProvider(tp)
	otel.SetLoggerProvider(lp)
	otel.SetMeterProvider(mp)
	otel.SetTextMapPropagator(propagation.TraceContext{})

	meter := mp.Meter("estige")
	otelRequests, err = meter.Int64Counter("estige.http.requests")
	if err != nil {
		logLine(sevWarn, "[estige] otel metric requests: %v", err)
	}
	otelDuration, err = meter.Float64Histogram("estige.http.duration", otelmetric.WithUnit("s"))
	if err != nil {
		logLine(sevWarn, "[estige] otel metric duration: %v", err)
	}

	otelShutdownMux.Lock()
	otelShutdownFn = func(ctx context.Context) error {
		return errors.Join(tp.Shutdown(ctx), lp.Shutdown(ctx), mp.Shutdown(ctx))
	}
	otelShutdownMux.Unlock()

	prev := activeSink
	activeSink = &otelSink{inner: prev, logger: lp.Logger("estige")}
	otelActive.Store(true)
}

func shutdownOTel() {
	otelShutdownMux.Lock()
	fn := otelShutdownFn
	otelShutdownFn = nil
	otelShutdownMux.Unlock()
	if fn == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := fn(ctx); err != nil {
		logLine(sevWarn, "[estige] otel shutdown: %v", err)
	}
}

// otelSink keeps the d151/d155 stream path and emits the same record as an OTel
// log record. trace_id/span_id arrive as journal fields from logAccess and
// become the log record's context, so logs join traces.
type otelSink struct {
	inner  logSink
	logger otellog.Logger
}

func (s *otelSink) emit(sev severity, text string, fields []journalField) {
	s.inner.emit(sev, text, fields)
	rec := otellog.Record{}
	rec.SetTimestamp(time.Now())
	rec.SetSeverity(otellog.Severity(sev.number()))
	rec.SetSeverityText(severityText(sev))
	rec.SetBody(attribute.StringValue(text))
	attrs := make([]attribute.KeyValue, 0, len(fields))
	for _, f := range fields {
		attrs = append(attrs, attribute.String(f.name, f.value))
	}
	if len(attrs) > 0 {
		rec.AddAttributes(attrs...)
	}
	ctx := context.Background()
	if tid, sid, ok := traceIDsFromFields(fields); ok {
		ctx = contextWithSpanContext(ctx, tid, sid)
	}
	s.logger.Emit(ctx, rec)
}

func severityText(sev severity) string {
	switch sev {
	case sevFatal:
		return "FATAL"
	case sevError:
		return "ERROR"
	case sevWarn:
		return "WARN"
	default:
		return "INFO"
	}
}

func traceIDsFromFields(fields []journalField) (string, string, bool) {
	var tid, sid string
	for _, f := range fields {
		switch f.name {
		case "TRACE_ID":
			tid = f.value
		case "SPAN_ID":
			sid = f.value
		}
	}
	return tid, sid, tid != "" && sid != ""
}

// instrumentHandler wraps a handler with otelhttp only when OTel is active, so
// the default path keeps zero extra middleware.
func instrumentHandler(operation string, next http.Handler) http.Handler {
	if !otelActive.Load() {
		return next
	}
	return otelhttp.NewHandler(next, operation)
}

func spanIDsForRequest(r *http.Request) (string, string) {
	sc := oteltrace.SpanContextFromContext(r.Context())
	if !sc.IsValid() {
		return "", ""
	}
	return sc.TraceID().String(), sc.SpanID().String()
}

func recordRequestMetric(ctx context.Context, status int, method string, elapsed time.Duration) {
	attrs := otelmetric.WithAttributes(
		attribute.String("http.request.method", method),
		attribute.Int("http.response.status_code", status),
	)
	if otelRequests != nil {
		otelRequests.Add(ctx, 1, attrs)
	}
	if otelDuration != nil {
		otelDuration.Record(ctx, elapsed.Seconds(), attrs)
	}
}

func contextWithSpanContext(ctx context.Context, traceID, spanID string) context.Context {
	tid, okT := decodeTraceID(traceID)
	sid, okS := decodeSpanID(spanID)
	if !okT || !okS {
		return ctx
	}
	sc := oteltrace.NewSpanContext(oteltrace.SpanContextConfig{
		TraceID:    oteltrace.TraceID(tid),
		SpanID:     oteltrace.SpanID(sid),
		TraceFlags: oteltrace.FlagsSampled,
		Remote:     true,
	})
	return oteltrace.ContextWithSpanContext(ctx, sc)
}

func decodeTraceID(s string) ([16]byte, bool) {
	var out [16]byte
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != len(out) {
		return out, false
	}
	copy(out[:], b)
	return out, true
}

func decodeSpanID(s string) ([8]byte, bool) {
	var out [8]byte
	b, err := hex.DecodeString(s)
	if err != nil || len(b) != len(out) {
		return out, false
	}
	copy(out[:], b)
	return out, true
}
