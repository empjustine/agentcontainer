// dump.go — the fault projection writer (docs/d157).
//
// WHY NDJSON of OTLP JSON on stderr: each line is a complete
// ExportLogsServiceRequest or ExportTraceServiceRequest, so `jq` reads a dump
// without a bespoke decoder and OTel tooling can decode every record line.
// The first line is an OTLP log request carrying the header attributes.
package main

import (
	"errors"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

func anyString(v string) *commonpb.AnyValue {
	return &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: v}}
}

func anyBool(v bool) *commonpb.AnyValue {
	return &commonpb.AnyValue{Value: &commonpb.AnyValue_BoolValue{BoolValue: v}}
}

func headerLine(t trigger, snap snapshot, now time.Time) ([]byte, error) {
	ids := make([]string, 0, len(snap.stats))
	for id := range snap.stats {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	attrs := make([]*commonpb.KeyValue, 0, 4+2*len(ids))
	attrs = append(attrs,
		&commonpb.KeyValue{Key: "recorder.trigger", Value: anyString(t.reason)},
		&commonpb.KeyValue{Key: "recorder.scope", Value: anyString(t.scope)},
		&commonpb.KeyValue{Key: "recorder.keep_min", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: int64(t.keepMin)}}},
		&commonpb.KeyValue{Key: "recorder.keep_max", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: int64(t.keepMax)}}},
	)
	for _, id := range ids {
		st := snap.stats[id]
		attrs = append(attrs,
			&commonpb.KeyValue{Key: "recorder.slot." + id + ".kept", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: int64(st.kept)}}},
			&commonpb.KeyValue{Key: "recorder.slot." + id + ".dropped", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: int64(st.dropped)}}},
		)
	}
	req := &collectlogs.ExportLogsServiceRequest{
		ResourceLogs: []*logspb.ResourceLogs{{
			ScopeLogs: []*logspb.ScopeLogs{{
				Scope: &commonpb.InstrumentationScope{Name: "otel-flightrecorder"},
				LogRecords: []*logspb.LogRecord{{
					TimeUnixNano:   uint64(now.UnixNano()),
					SeverityNumber: logspb.SeverityNumber_SEVERITY_NUMBER_INFO,
					Body:           &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: "recorder dump header"}},
					Attributes:     attrs,
				}},
			}},
		}},
	}
	return protojson.Marshal(req)
}

func recordLine(e ringEntry) ([]byte, error) {
	switch e.kind {
	case signalLog:
		var req collectlogs.ExportLogsServiceRequest
		if err := proto.Unmarshal(e.payload, &req); err != nil {
			return nil, err
		}
		return protojson.Marshal(&req)
	case signalSpan:
		var req collecttrace.ExportTraceServiceRequest
		if err := proto.Unmarshal(e.payload, &req); err != nil {
			return nil, err
		}
		return protojson.Marshal(&req)
	default:
		return nil, fmt.Errorf("unknown signal kind %d", e.kind)
	}
}

func dumpLines(snap snapshot) ([][]byte, error) {
	lines := make([][]byte, 0, len(snap.entries))
	for _, se := range snap.entries {
		line, err := recordLine(se.entry)
		if err != nil {
			return nil, err
		}
		lines = append(lines, append(line, '\n'))
	}
	return lines, nil
}

// writeDump always targets the stderr stream (which systemd turns into journal
// text): the recorder is a stream helper, not a file sink (d157 amendment).
func (r *Recorder) writeDump(t trigger, snap snapshot) error {
	lines, err := dumpLines(snap)
	if err != nil {
		return err
	}
	header, err := headerLine(t, snap, time.Now().UTC())
	if err != nil {
		return err
	}
	out := r.cfg.streamOut
	if out == nil {
		return errors.New("no dump destination")
	}
	out(append(header, '\n'))
	for _, line := range lines {
		out(line)
	}
	return nil
}

// readDumpLines is the test/operator helper for a dump payload: read each line
// as one OTLP JSON message.
func readDumpLines(path string) ([][]byte, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var out [][]byte
	for line := range strings.SplitSeq(strings.TrimSpace(string(raw)), "\n") {
		if line != "" {
			out = append(out, []byte(line))
		}
	}
	return out, nil
}

func parseHeader(path string) (map[string]string, error) {
	lines, err := readDumpLines(path)
	if err != nil {
		return nil, err
	}
	if len(lines) == 0 {
		return nil, errors.New("empty dump")
	}
	var req collectlogs.ExportLogsServiceRequest
	if err := protojson.Unmarshal(lines[0], &req); err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, rl := range req.GetResourceLogs() {
		for _, sl := range rl.GetScopeLogs() {
			for _, lr := range sl.GetLogRecords() {
				for _, kv := range lr.GetAttributes() {
					out[kv.GetKey()] = attrValueString(kv.GetValue())
				}
			}
		}
	}
	return out, nil
}

func attrValueString(v *commonpb.AnyValue) string {
	switch x := v.GetValue().(type) {
	case *commonpb.AnyValue_StringValue:
		return x.StringValue
	case *commonpb.AnyValue_BoolValue:
		return strconv.FormatBool(x.BoolValue)
	case *commonpb.AnyValue_IntValue:
		return strconv.FormatInt(x.IntValue, 10)
	case *commonpb.AnyValue_DoubleValue:
		return strconv.FormatFloat(x.DoubleValue, 'f', -1, 64)
	default:
		return ""
	}
}
