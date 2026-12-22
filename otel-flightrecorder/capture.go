// capture.go — stdout/stderr JSONL adapter for children that do not speak OTLP
// (docs/d293). A d151 record becomes an OTLP log on the run trace; any other
// line keeps the plain stream fallback.
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
)

const capturedService = "captured-stdio"

type jsonlCapture struct {
	rec     *Recorder
	command []string
	traceID []byte
	spanID  []byte
	mu      sync.Mutex
}

func newJSONLCapture(rec *Recorder, command []string) (*jsonlCapture, error) {
	traceID := make([]byte, 16)
	spanID := make([]byte, 8)
	if _, err := rand.Read(traceID); err != nil {
		return nil, err
	}
	if _, err := rand.Read(spanID); err != nil {
		return nil, err
	}
	return &jsonlCapture{rec: rec, command: command, traceID: traceID, spanID: spanID}, nil
}

func (c *jsonlCapture) traceparent() string {
	return "00-" + hex.EncodeToString(c.traceID) + "-" + hex.EncodeToString(c.spanID) + "-01"
}

func (c *jsonlCapture) consume(reader io.Reader, fallback io.Writer) {
	br := bufio.NewReader(reader)
	for {
		line, err := br.ReadString('\n')
		if len(line) > 0 {
			text := strings.TrimRight(line, "\r\n")
			if !c.handleLine(text) {
				_, _ = io.WriteString(fallback, line)
			}
		}
		if err != nil {
			return
		}
	}
}

func (c *jsonlCapture) handleLine(text string) bool {
	dec := json.NewDecoder(strings.NewReader(text))
	dec.UseNumber()
	var record map[string]any
	if err := dec.Decode(&record); err != nil {
		return false
	}
	msg, ok := record["msg"].(string)
	if !ok {
		return false
	}
	severity := int32(9)
	if n, ok := asInt64(record["severityNumber"]); ok {
		severity = int32(n)
	}
	tsMs := time.Now().UnixMilli()
	if n, ok := asInt64(record["ts"]); ok && n > 0 {
		tsMs = n
	}
	tool, _ := record["tool"].(string)
	serviceName := tool
	if serviceName == "" {
		serviceName = capturedService
	}
	traceID := c.traceID
	if raw, ok := record["trace_id"].(string); ok {
		if decoded, err := hex.DecodeString(raw); err == nil && len(decoded) == 16 {
			traceID = decoded
		}
	}
	spanID := c.spanID
	if raw, ok := record["span_id"].(string); ok {
		if decoded, err := hex.DecodeString(raw); err == nil && len(decoded) == 8 {
			spanID = decoded
		}
	}
	skip := map[string]bool{
		"msg": true, "ts": true, "severityNumber": true, "tool": true,
		"trace_id": true, "span_id": true,
	}
	keys := make([]string, 0, len(record))
	for key := range record {
		if !skip[key] {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	attrs := make([]*commonpb.KeyValue, 0, len(keys))
	for _, key := range keys {
		attrs = append(attrs, &commonpb.KeyValue{Key: key, Value: jsonValue(record[key])})
	}
	logRecord := &logspb.LogRecord{
		TimeUnixNano:   uint64(tsMs) * 1_000_000,
		TraceId:        traceID,
		SpanId:         spanID,
		SeverityNumber: logspb.SeverityNumber(severity),
		Body:           anyString(msg),
		Attributes:     attrs,
	}
	req := &collectlogs.ExportLogsServiceRequest{
		ResourceLogs: []*logspb.ResourceLogs{{
			Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{
				{Key: "service.name", Value: anyString(serviceName)},
			}},
			ScopeLogs: []*logspb.ScopeLogs{{
				Scope:      &commonpb.InstrumentationScope{Name: "otel-flightrecorder.capture"},
				LogRecords: []*logspb.LogRecord{logRecord},
			}},
		}},
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	_, _ = c.rec.exportLogs(context.Background(), req)
	if c.rec.cfg.mode != modeLive {
		c.rec.cfg.log.emitLog(req.GetResourceLogs()[0].GetResource(), logRecord)
	}
	return true
}

func (c *jsonlCapture) recordSpan(started time.Time, exitCode int) {
	ended := time.Now()
	req := &collecttrace.ExportTraceServiceRequest{
		ResourceSpans: []*tracepb.ResourceSpans{{
			Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{
				{Key: "service.name", Value: anyString(capturedService)},
			}},
			ScopeSpans: []*tracepb.ScopeSpans{{
				Scope: &commonpb.InstrumentationScope{Name: "otel-flightrecorder.capture"},
				Spans: []*tracepb.Span{{
					TraceId:           c.traceID,
					SpanId:            c.spanID,
					Name:              "child",
					Kind:              tracepb.Span_SPAN_KIND_INTERNAL,
					StartTimeUnixNano: uint64(started.UnixNano()),
					EndTimeUnixNano:   uint64(ended.UnixNano()),
					Attributes: []*commonpb.KeyValue{
						{Key: "process.command", Value: anyString(strings.Join(c.command, " "))},
						{Key: "process.exit.code", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: int64(exitCode)}}},
					},
				}},
			}},
		}},
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	_, _ = c.rec.exportTraces(context.Background(), req)
}

func asInt64(value any) (int64, bool) {
	switch v := value.(type) {
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return n, true
		}
		if f, err := v.Float64(); err == nil {
			return int64(f), true
		}
	case float64:
		return int64(v), true
	case int64:
		return v, true
	}
	return 0, false
}

func jsonValue(value any) *commonpb.AnyValue {
	switch v := value.(type) {
	case nil:
		return anyString("null")
	case string:
		return anyString(v)
	case bool:
		return anyBool(v)
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: n}}
		}
		if f, err := v.Float64(); err == nil {
			return &commonpb.AnyValue{Value: &commonpb.AnyValue_DoubleValue{DoubleValue: f}}
		}
		return anyString(v.String())
	case float64:
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_DoubleValue{DoubleValue: v}}
	case []any:
		values := make([]*commonpb.AnyValue, 0, len(v))
		for _, item := range v {
			values = append(values, jsonValue(item))
		}
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_ArrayValue{ArrayValue: &commonpb.ArrayValue{Values: values}}}
	case map[string]any:
		keys := make([]string, 0, len(v))
		for key := range v {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		values := make([]*commonpb.KeyValue, 0, len(keys))
		for _, key := range keys {
			values = append(values, &commonpb.KeyValue{Key: key, Value: jsonValue(v[key])})
		}
		return &commonpb.AnyValue{Value: &commonpb.AnyValue_KvlistValue{KvlistValue: &commonpb.KeyValueList{Values: values}}}
	default:
		return anyString(fmt.Sprint(v))
	}
}
