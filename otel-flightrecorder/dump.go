// dump.go — the fault projection writer (docs/d157).
//
// WHY NDJSON of OTLP JSON: each line is a complete ExportLogsServiceRequest or
// ExportTraceServiceRequest, so `jq` reads a dump without a bespoke decoder and
// OTel tooling can decode every record line. The first line is an OTLP log
// request carrying the header attributes (trigger, band, per-slot kept/dropped),
// which keeps the whole file on one standard wire format.
package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

var dumpGeneration atomic.Uint64

func anyString(v string) *commonpb.AnyValue {
	return &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: v}}
}

func anyBool(v bool) *commonpb.AnyValue {
	return &commonpb.AnyValue{Value: &commonpb.AnyValue_BoolValue{BoolValue: v}}
}

func headerLine(t trigger, snap snapshot, now time.Time) ([]byte, int, error) {
	ids := make([]string, 0, len(snap.stats))
	for id := range snap.stats {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	attrs := make([]*commonpb.KeyValue, 0, 5+2*len(ids))
	attrs = append(attrs,
		&commonpb.KeyValue{Key: "recorder.trigger", Value: anyString(t.reason)},
		&commonpb.KeyValue{Key: "recorder.scope", Value: anyString(t.scope)},
		&commonpb.KeyValue{Key: "recorder.keep_min", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: int64(t.keepMin)}}},
		&commonpb.KeyValue{Key: "recorder.keep_max", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: int64(t.keepMax)}}},
		&commonpb.KeyValue{Key: "recorder.truncated", Value: anyBool(false)},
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
	b, err := protojson.Marshal(req)
	if err != nil {
		return nil, 0, err
	}
	marker := []byte(`"boolValue":false`)
	idx := bytes.Index(b, marker)
	if idx < 0 {
		return nil, 0, errors.New("header lost its truncated marker")
	}
	return append(b, '\n'), idx + len(`"boolValue":`), nil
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

func sanitizeReason(reason string) string {
	var b strings.Builder
	for _, r := range reason {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		}
	}
	if b.Len() == 0 {
		return "dump"
	}
	return b.String()
}

func (r *Recorder) writeDump(t trigger, snap snapshot) (string, bool, error) {
	now := time.Now().UTC()
	header, truncatedOffset, err := headerLine(t, snap, now)
	if err != nil {
		return "", false, err
	}
	lines := make([][]byte, 0, len(snap.entries))
	for _, se := range snap.entries {
		line, err := recordLine(se.entry)
		if err != nil {
			return "", false, err
		}
		lines = append(lines, append(line, '\n'))
	}
	if !r.cfg.dumpToFile {
		out := r.cfg.streamOut
		if out == nil {
			return "", false, errors.New("no dump destination")
		}
		out(header)
		for _, line := range lines {
			out(line)
		}
		return stderrName, false, nil
	}
	if r.cfg.dumpDir == "" {
		return "", false, errors.New("no dump directory")
	}
	if err := os.MkdirAll(r.cfg.dumpDir, 0o700); err != nil {
		return "", false, err
	}
	gen := dumpGeneration.Add(1)
	name := fmt.Sprintf("%s-%s-%d.otlp.jsonl", now.Format("20060102T150405.000000000Z"), sanitizeReason(t.reason), gen)
	path := filepath.Join(r.cfg.dumpDir, name)
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", false, err
	}
	if _, err := f.Write(header); err != nil {
		_ = f.Close()
		return "", false, err
	}
	done := make(chan error, 1)
	go func() {
		for _, line := range lines {
			if _, err := f.Write(line); err != nil {
				done <- err
				return
			}
		}
		done <- nil
	}()
	timer := time.NewTimer(r.cfg.writeBudget)
	defer timer.Stop()
	var truncated bool
	select {
	case err := <-done:
		if err != nil {
			_ = f.Close()
			return path, false, err
		}
		if err := f.Close(); err != nil {
			return path, false, err
		}
	case <-timer.C:
		truncated = true
		_ = f.Close()
		//nolint:errcheck // timeout closed the file; the writer's error is the expected truncation
		<-done
		// Replace the equal-width marker in place so the header states the
		// bounded write without losing what was already written.
		wf, err := os.OpenFile(path, os.O_WRONLY, 0)
		if err == nil {
			_, _ = wf.WriteAt([]byte("true "), int64(truncatedOffset))
			_ = wf.Close()
		}
	}
	r.rotateDumps()
	return path, truncated, nil
}

func (r *Recorder) rotateDumps() {
	if !r.cfg.dumpToFile || r.cfg.dumpDir == "" || r.cfg.keepDumps <= 0 {
		return
	}
	matches, err := filepath.Glob(filepath.Join(r.cfg.dumpDir, "*.otlp.jsonl"))
	if err != nil || len(matches) <= r.cfg.keepDumps {
		return
	}
	sort.Strings(matches)
	for _, old := range matches[:len(matches)-r.cfg.keepDumps] {
		_ = os.Remove(old)
	}
}

// splitDumpLines is the test/operator helper for a file dump: read each line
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
