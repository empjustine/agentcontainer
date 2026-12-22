// journald.go — the recorder's own structured log output under systemd (d299).
//
// A d155/d151 record has fields already; systemd journald wants them as its
// native datagram protocol, not as a JSON line hidden in MESSAGE. The socket
// is write-side only: this file logs the recorder's own records and live OTLP
// records to journald when systemd attached its streams; it does not accept
// inbound journald traffic (see docs/d299).
package main

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"

	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
)

var journalSocketPath = "/run/systemd/journal/socket"

var journalSocketDial = func(path string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(context.Background(), "unixgram", path)
}

const (
	otelSeverityDebug = 5
	otelSeverityInfo  = 9
	otelSeverityWarn  = 13
	otelSeverityError = 17
	otelSeverityFatal = 21

	journalIdentifier = "otel-flightrecorder"

	modeLive  = "live"
	modeQuiet = "quiet"

	journalErrorField   = "ERROR"
	journalTraceIDField = "TRACE_ID"
	journalSpanIDField  = "SPAN_ID"
)

type journalField struct {
	name  string
	value string
}

// toolLogger is the one output sink for recorder-owned log records. Under
// systemd it writes journald datagrams; elsewhere it keeps the old stderr
// text path (with the same fallback when the journal socket disappears).
type toolLogger struct {
	mu       sync.Mutex
	conn     net.Conn
	fallback io.Writer
}

func newToolLogger() *toolLogger {
	l := &toolLogger{fallback: os.Stderr}
	if !journalStreamMatches() {
		return l
	}
	conn, err := journalSocketDial(journalSocketPath)
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "[otel-flightrecorder] journal detected but %s is unreachable, writing stderr instead: %v\n", journalSocketPath, err)
		return l
	}
	l.conn = conn
	return l
}

func (l *toolLogger) close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.conn != nil {
		_ = l.conn.Close()
		l.conn = nil
	}
}

func (l *toolLogger) hasJournal() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.conn != nil
}

func (l *toolLogger) info(msg string, fields ...journalField) {
	l.emit(otelSeverityInfo, msg, fields...)
}

func (l *toolLogger) warn(msg string, fields ...journalField) {
	l.emit(otelSeverityWarn, msg, fields...)
}

func (l *toolLogger) error(msg string, fields ...journalField) {
	l.emit(otelSeverityError, msg, fields...)
}

func (l *toolLogger) emit(severity int, msg string, fields ...journalField) {
	wrote := false
	var writeErr error
	l.mu.Lock()
	if l.conn != nil {
		_, writeErr = l.conn.Write(journalDatagram(severity, msg, fields))
		if writeErr == nil {
			wrote = true
		} else {
			_ = l.conn.Close()
			l.conn = nil
		}
	}
	l.mu.Unlock()
	if writeErr != nil {
		_, _ = fmt.Fprintf(l.fallback, "[otel-flightrecorder] journal socket write failed, falling back to stderr: %v\n", writeErr)
	}
	if wrote {
		return
	}
	line := msg
	if !strings.HasPrefix(line, "[otel-flightrecorder]") {
		line = "[otel-flightrecorder] " + line
	}
	_, _ = fmt.Fprintln(l.fallback, line)
}

// journalStreamMatches detects systemd's stream attachment the same way
// estige does (d155): JOURNAL_STREAM is a device:inode pair for stdout or
// stderr, and a malformed value is a mismatch, never a guess.
func journalStreamMatches() bool {
	return journalStreamMatchesFor(os.Getenv("JOURNAL_STREAM"), os.Stdout, os.Stderr)
}

func journalStreamMatchesFor(raw string, files ...*os.File) bool {
	devText, inoText, ok := strings.Cut(raw, ":")
	if !ok {
		return false
	}
	dev, err := strconv.ParseUint(devText, 10, 64)
	if err != nil {
		return false
	}
	ino, err := strconv.ParseUint(inoText, 10, 64)
	if err != nil {
		return false
	}
	for _, file := range files {
		info, err := file.Stat()
		if err != nil {
			continue
		}
		st, ok := info.Sys().(*syscall.Stat_t)
		if ok && uint64(st.Dev) == dev && uint64(st.Ino) == ino {
			return true
		}
	}
	return false
}

func journalPriority(severity int) int {
	switch {
	case severity >= otelSeverityFatal:
		return 2
	case severity >= otelSeverityError:
		return 3
	case severity >= otelSeverityWarn:
		return 4
	case severity >= otelSeverityInfo:
		return 6
	default:
		return 7
	}
}

// journalDatagram encodes one entry in systemd's native journal protocol.
// Values containing newlines use the binary form so a value cannot forge a
// second field; every field is one datagram.
func journalDatagram(severity int, msg string, fields []journalField) []byte {
	var b []byte
	appendText := func(name, value string) {
		if strings.ContainsRune(value, '\n') {
			b = append(b, name...)
			b = append(b, '\n')
			var size [8]byte
			binary.LittleEndian.PutUint64(size[:], uint64(len(value)))
			b = append(b, size[:]...)
			b = append(b, value...)
			b = append(b, '\n')
			return
		}
		b = append(b, name...)
		b = append(b, '=')
		b = append(b, value...)
		b = append(b, '\n')
	}
	if severity == 0 {
		severity = otelSeverityInfo
	}
	appendText("PRIORITY", strconv.Itoa(journalPriority(severity)))
	appendText("SEVERITY_NUMBER", strconv.Itoa(severity))
	appendText("SYSLOG_IDENTIFIER", journalIdentifier)
	appendText("TOOL", journalIdentifier)
	appendText("MESSAGE", msg)
	for _, field := range fields {
		if field.name == "" || field.name == "MESSAGE" || field.name == "PRIORITY" ||
			field.name == "SEVERITY_NUMBER" || field.name == "SYSLOG_IDENTIFIER" || field.name == "TOOL" {
			continue
		}
		appendText(field.name, field.value)
	}
	return b
}

func journalFieldName(name string) string {
	var b strings.Builder
	for _, r := range strings.ToUpper(name) {
		if (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "_")
	if out == "" {
		out = "ATTR"
	}
	if out[0] >= '0' && out[0] <= '9' {
		out = "ATTR_" + out
	}
	switch out {
	case "MESSAGE", "PRIORITY", "SEVERITY_NUMBER", "SYSLOG_IDENTIFIER", "TOOL", journalTraceIDField, journalSpanIDField:
		out = "ATTR_" + out
	}
	return out
}

func anyValueString(value *commonpb.AnyValue) string {
	if value == nil {
		return ""
	}
	switch v := value.GetValue().(type) {
	case *commonpb.AnyValue_StringValue:
		return v.StringValue
	case *commonpb.AnyValue_BoolValue:
		if v.BoolValue {
			return "true"
		}
		return "false"
	case *commonpb.AnyValue_IntValue:
		return strconv.FormatInt(v.IntValue, 10)
	case *commonpb.AnyValue_DoubleValue:
		return strconv.FormatFloat(v.DoubleValue, 'f', -1, 64)
	case *commonpb.AnyValue_BytesValue:
		return base64.StdEncoding.EncodeToString(v.BytesValue)
	case *commonpb.AnyValue_ArrayValue:
		parts := make([]string, 0, len(v.ArrayValue.GetValues()))
		for _, item := range v.ArrayValue.GetValues() {
			parts = append(parts, anyValueString(item))
		}
		return "[" + strings.Join(parts, ",") + "]"
	case *commonpb.AnyValue_KvlistValue:
		parts := make([]string, 0, len(v.KvlistValue.GetValues()))
		for _, item := range v.KvlistValue.GetValues() {
			parts = append(parts, item.GetKey()+"="+anyValueString(item.GetValue()))
		}
		return "{" + strings.Join(parts, ",") + "}"
	default:
		return ""
	}
}

func (l *toolLogger) emitLog(resource *resourcepb.Resource, record *logspb.LogRecord) {
	if l == nil || !l.hasJournal() {
		return
	}
	severity := int(record.GetSeverityNumber())
	if severity == 0 {
		severity = otelSeverityInfo
	}
	body := anyValueString(record.GetBody())
	if body == "" {
		body = "log record"
	}
	fields := make([]journalField, 0, len(resource.GetAttributes())+len(record.GetAttributes())+2)
	for _, attribute := range resource.GetAttributes() {
		fields = append(fields, journalField{journalFieldName(attribute.GetKey()), anyValueString(attribute.GetValue())})
	}
	for _, attribute := range record.GetAttributes() {
		fields = append(fields, journalField{journalFieldName(attribute.GetKey()), anyValueString(attribute.GetValue())})
	}
	if tid := traceIDHex(record.GetTraceId()); tid != "" {
		fields = append(fields, journalField{journalTraceIDField, tid})
	}
	if sid := traceIDHex(record.GetSpanId()); sid != "" {
		fields = append(fields, journalField{journalSpanIDField, sid})
	}
	l.emit(severity, body, fields...)
}

func (l *toolLogger) emitSpan(resource *resourcepb.Resource, span *tracepb.Span) {
	if l == nil || !l.hasJournal() {
		return
	}
	severity := otelSeverityInfo
	if span.GetStatus().GetCode() == tracepb.Status_STATUS_CODE_ERROR || hasExceptionEvent(span) {
		severity = otelSeverityError
	}
	msg := span.GetName()
	if msg == "" {
		msg = "span"
	}
	fields := make([]journalField, 0, len(resource.GetAttributes())+len(span.GetAttributes())+4)
	fields = append(fields, journalField{"EVENT", "span"})
	for _, attribute := range resource.GetAttributes() {
		fields = append(fields, journalField{journalFieldName(attribute.GetKey()), anyValueString(attribute.GetValue())})
	}
	for _, attribute := range span.GetAttributes() {
		fields = append(fields, journalField{journalFieldName(attribute.GetKey()), anyValueString(attribute.GetValue())})
	}
	if tid := traceIDHex(span.GetTraceId()); tid != "" {
		fields = append(fields, journalField{journalTraceIDField, tid})
	}
	if sid := traceIDHex(span.GetSpanId()); sid != "" {
		fields = append(fields, journalField{journalSpanIDField, sid})
	}
	if end := span.GetEndTimeUnixNano(); end != 0 && span.GetStartTimeUnixNano() != 0 && end >= span.GetStartTimeUnixNano() {
		fields = append(fields, journalField{"DURATION_MS", strconv.FormatInt(int64((end-span.GetStartTimeUnixNano())/1_000_000), 10)})
	}
	l.emit(severity, msg, fields...)
}
