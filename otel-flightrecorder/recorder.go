// recorder.go — the OTLP receiver and bounded ring buffer (docs/d157).
//
// WHY a recorder is its own unit: a folder is a copy unit (docs/d113), and the
// recorder is invoked as a supervisor rather than imported by the units whose
// telemetry it keeps. The ring holds marshalled OTLP messages, never the
// generated protobuf objects a caller may reuse after Consume returns.
package main

import (
	"context"
	"encoding/hex"
	"sort"
	"sync"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	logspb "go.opentelemetry.io/proto/otlp/logs/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"
)

const (
	severityWarn  = 13
	severityError = 17

	scopeAll       = "all"
	scopeGlobal    = "global"
	scopeID        = "id"
	reasonAppFault = "app-fault"
)

type signalKind uint8

const (
	signalLog signalKind = iota
	signalSpan
)

// ringEntry is one marshalled OTLP export request holding a single record or
// span. The bytes are serialized OTLP rather than a pointer into the request
// because proto objects are pooled by SDKs after Consume* returns (d157).
type ringEntry struct {
	kind     signalKind
	traceID  string
	severity int
	payload  []byte
	seq      uint64
	ts       int64
}

type slot struct {
	id      string
	entries []ringEntry
	dropped uint64
}

// trigger is the data-driven projection row from d157: scope, band, prune.
type trigger struct {
	reason  string
	scope   string // "all", "id", "global"
	id      string
	keepMin int
	keepMax int
	prune   bool
}

// triggerTable is d157 R8's one projection table: static triggers keep their
// scope, band and pruning in data so a new trigger is a row, not a branch at
// its call site. Dynamic id and app-declared bands are filled in by the caller.
var triggerTable = map[string]trigger{
	"child-failure":    {reason: "child-failure", scope: scopeAll, keepMin: 0, keepMax: 24, prune: true},
	"signal-int":       {reason: "signal-int", scope: scopeAll, keepMin: 0, keepMax: 24, prune: true},
	"signal-term":      {reason: "signal-term", scope: scopeAll, keepMin: 0, keepMax: 24, prune: true},
	"signal-quit":      {reason: "signal-quit", scope: scopeAll, keepMin: 0, keepMax: 24, prune: true},
	"signal-hup":       {reason: "signal-hup", scope: scopeAll, keepMin: 0, keepMax: 24, prune: true},
	"signal-usr1":      {reason: "signal-usr1", scope: scopeAll, keepMin: 0, keepMax: 24, prune: false},
	"warning-id":       {reason: "warning", scope: scopeID, keepMin: 0, keepMax: 24, prune: true},
	"warning-global":   {reason: "warning", scope: scopeGlobal, keepMin: 5, keepMax: 24, prune: true},
	"app-fault-all":    {reason: reasonAppFault, scope: scopeAll, keepMin: 0, keepMax: 13, prune: true},
	"app-fault-id":     {reason: reasonAppFault, scope: scopeID, keepMin: 0, keepMax: 13, prune: true},
	"app-fault-global": {reason: reasonAppFault, scope: scopeGlobal, keepMin: 0, keepMax: 13, prune: true},
}

func triggerRow(name string) trigger {
	return triggerTable[name]
}

type recorderConfig struct {
	maxSlots  int
	perSlot   int
	mode      string // "live" | "quiet"
	streamOut func([]byte)
	forward   *forwarder
	log       *toolLogger
}

// Recorder is the bounded fair-share ring; the two OTLP gRPC services are thin
// wrappers below because Go cannot overload the two Export methods on one type.
type Recorder struct {
	cfg recorderConfig

	mu       sync.Mutex
	slots    []*slot
	byID     map[string]*slot
	hand     int
	global   slot // id is "" and dropped is the global ring's drop count
	seq      uint64
	slotsOut int // number of occupied slots, kept for the dump header

	// dumpMu serializes dump generations; ring mutexes are never held across
	// the bounded write, so a slow dump cannot block Consume (d157 R4/R13).
	dumpMu  sync.Mutex
	dumping bool
	pending *queuedDump
}

type queuedDump struct {
	trigger trigger
	done    chan struct{}
}

func newRecorder(cfg recorderConfig) *Recorder {
	if cfg.maxSlots <= 0 {
		cfg.maxSlots = 1024
	}
	if cfg.perSlot <= 0 {
		cfg.perSlot = 64
	}
	if cfg.mode == "" {
		cfg.mode = modeLive
	}
	return &Recorder{
		cfg:   cfg,
		slots: make([]*slot, cfg.maxSlots),
		byID:  make(map[string]*slot, cfg.maxSlots),
	}
}

// add stores one entry, evicting the oldest record of its own slot when the
// fair-share quota is full. A new correlation id arriving at a full table
// reuses the slot under the clock hand, so no verbose id can evict another
// id's records below its quota (d154).
func (r *Recorder) add(e ringEntry) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.seq++
	e.seq = r.seq
	if e.ts == 0 {
		e.ts = time.Now().UnixMilli()
	}
	if e.traceID == "" {
		r.global.entries, r.global.dropped = appendBounded(r.global.entries, e, r.cfg.perSlot, r.global.dropped)
		return
	}
	s, ok := r.byID[e.traceID]
	if !ok {
		if r.slotsOut < r.cfg.maxSlots {
			s = &slot{id: e.traceID}
			for i := 0; i < r.cfg.maxSlots; i++ {
				idx := (r.hand + i) % r.cfg.maxSlots
				if r.slots[idx] == nil {
					r.slots[idx] = s
					r.hand = (idx + 1) % r.cfg.maxSlots
					break
				}
			}
		} else {
			idx := r.hand
			s = &slot{id: e.traceID}
			delete(r.byID, r.slots[idx].id)
			r.slots[idx] = s
			r.hand = (idx + 1) % r.cfg.maxSlots
		}
		r.byID[e.traceID] = s
		r.slotsOut++
	}
	s.entries, s.dropped = appendBounded(s.entries, e, r.cfg.perSlot, s.dropped)
}

func appendBounded(entries []ringEntry, e ringEntry, limit int, dropped uint64) ([]ringEntry, uint64) {
	if len(entries) >= limit {
		copy(entries, entries[1:])
		entries[len(entries)-1] = e
		return entries, dropped + 1
	}
	return append(entries, e), dropped
}

func (r *Recorder) discard() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := range r.slots {
		r.slots[i] = nil
	}
	r.byID = make(map[string]*slot, r.cfg.maxSlots)
	r.slotsOut = 0
	r.hand = 0
	r.global = slot{}
}

// exportLogs handles the OTLP logs service. A recorder never rejects a
// Consume (d157): internal failures are reported on stderr and the caller gets
// a successful response so telemetry cannot become an outage mode.
func (r *Recorder) exportLogs(ctx context.Context, req *collectlogs.ExportLogsServiceRequest) (*collectlogs.ExportLogsServiceResponse, error) {
	if r.cfg.forward != nil {
		go r.cfg.forward.forwardLogs(context.WithoutCancel(ctx), cloneLogsRequest(req))
	}
	for _, rl := range req.GetResourceLogs() {
		for _, sl := range rl.GetScopeLogs() {
			for _, lr := range sl.GetLogRecords() {
				payload, err := proto.Marshal(&collectlogs.ExportLogsServiceRequest{
					ResourceLogs: []*logspb.ResourceLogs{{
						Resource:  rl.GetResource(),
						SchemaUrl: rl.GetSchemaUrl(),
						ScopeLogs: []*logspb.ScopeLogs{{
							Scope:      sl.GetScope(),
							SchemaUrl:  sl.GetSchemaUrl(),
							LogRecords: []*logspb.LogRecord{lr},
						}},
					}},
				})
				if err != nil {
					continue
				}
				traceID := traceIDHex(lr.GetTraceId())
				severity := int(lr.GetSeverityNumber())
				e := ringEntry{kind: signalLog, traceID: traceID, severity: severity, payload: payload, ts: time.Now().UnixMilli()}
				r.add(e)
				r.afterRecord(e, lr.GetAttributes(), func() {
					if r.cfg.log != nil {
						r.cfg.log.emitLog(rl.GetResource(), lr)
					}
				})
			}
		}
	}
	return &collectlogs.ExportLogsServiceResponse{}, nil
}

// exportTraces handles the OTLP traces service.
func (r *Recorder) exportTraces(ctx context.Context, req *collecttrace.ExportTraceServiceRequest) (*collecttrace.ExportTraceServiceResponse, error) {
	if r.cfg.forward != nil {
		go r.cfg.forward.forwardTraces(context.WithoutCancel(ctx), cloneTracesRequest(req))
	}
	for _, rs := range req.GetResourceSpans() {
		for _, ss := range rs.GetScopeSpans() {
			for _, sp := range ss.GetSpans() {
				payload, err := proto.Marshal(&collecttrace.ExportTraceServiceRequest{
					ResourceSpans: []*tracepb.ResourceSpans{{
						Resource:  rs.GetResource(),
						SchemaUrl: rs.GetSchemaUrl(),
						ScopeSpans: []*tracepb.ScopeSpans{{
							Scope:     ss.GetScope(),
							SchemaUrl: ss.GetSchemaUrl(),
							Spans:     []*tracepb.Span{sp},
						}},
					}},
				})
				if err != nil {
					continue
				}
				severity := 9
				if sp.GetStatus().GetCode() == tracepb.Status_STATUS_CODE_ERROR || hasExceptionEvent(sp) {
					severity = severityError
				}
				e := ringEntry{kind: signalSpan, traceID: traceIDHex(sp.GetTraceId()), severity: severity, payload: payload, ts: time.Now().UnixMilli()}
				attrs := sp.GetAttributes()
				if events := sp.GetEvents(); len(events) > 0 {
					combined := make([]*commonpb.KeyValue, 0, len(attrs)+len(events))
					combined = append(combined, attrs...)
					for _, event := range events {
						combined = append(combined, event.GetAttributes()...)
					}
					attrs = combined
				}
				r.add(e)
				r.afterRecord(e, attrs, func() {
					if r.cfg.log != nil {
						r.cfg.log.emitSpan(rs.GetResource(), sp)
					}
				})
			}
		}
	}
	return &collecttrace.ExportTraceServiceResponse{}, nil
}

func hasExceptionEvent(sp *tracepb.Span) bool {
	for _, ev := range sp.GetEvents() {
		if ev.GetName() == "exception" {
			return true
		}
	}
	return false
}

func traceIDHex(id []byte) string {
	if len(id) == 0 {
		return ""
	}
	allZero := true
	for _, b := range id {
		if b != 0 {
			allZero = false
			break
		}
	}
	if allZero {
		return ""
	}
	return hex.EncodeToString(id)
}

func (r *Recorder) afterRecord(e ringEntry, attrs []*commonpb.KeyValue, journalOutput func()) {
	if r.cfg.mode == modeLive {
		if r.cfg.log != nil && r.cfg.log.hasJournal() && journalOutput != nil {
			journalOutput()
		} else if r.cfg.streamOut != nil {
			if line, err := recordLine(e); err == nil {
				r.cfg.streamOut(append(line, '\n'))
			}
		}
	}
	if scope, ok := attrString(attrs, "recorder.dump"); ok {
		switch scope {
		case scopeAll:
			row := triggerRow("app-fault-all")
			overlayBand(&row, attrs)
			r.dump(row)
		case scopeID:
			if e.traceID != "" {
				row := triggerRow("app-fault-id")
				row.id = e.traceID
				overlayBand(&row, attrs)
				r.dump(row)
			} else {
				row := triggerRow("app-fault-global")
				overlayBand(&row, attrs)
				r.dump(row)
			}
		}
		return
	}
	if e.severity < severityWarn {
		return
	}
	if e.traceID != "" {
		row := triggerRow("warning-id")
		row.id = e.traceID
		r.dump(row)
		return
	}
	r.dump(triggerRow("warning-global"))
}

func overlayBand(row *trigger, attrs []*commonpb.KeyValue) {
	if v, ok := attrInt(attrs, "recorder.keep_min"); ok {
		row.keepMin = v
	}
	if v, ok := attrInt(attrs, "recorder.keep_max"); ok {
		row.keepMax = v
	}
}

func attrString(attrs []*commonpb.KeyValue, key string) (string, bool) {
	for _, kv := range attrs {
		if kv.GetKey() == key {
			if v, ok := kv.GetValue().GetValue().(*commonpb.AnyValue_StringValue); ok {
				return v.StringValue, true
			}
		}
	}
	return "", false
}

func attrInt(attrs []*commonpb.KeyValue, key string) (int, bool) {
	for _, kv := range attrs {
		if kv.GetKey() == key {
			switch v := kv.GetValue().GetValue().(type) {
			case *commonpb.AnyValue_IntValue:
				return int(v.IntValue), true
			case *commonpb.AnyValue_DoubleValue:
				return int(v.DoubleValue), true
			}
		}
	}
	return 0, false
}

type snapshotEntry struct {
	entry ringEntry
	slot  string
}

type snapshot struct {
	entries []snapshotEntry
	stats   map[string]slotStat
}

type slotStat struct {
	kept    int
	dropped uint64
}

// collect snapshots the records a trigger selects, in timestamp order, plus the
// per-slot kept/dropped header facts. It does not prune; pruning waits for the
// dump write to complete (d157 R10).
func (r *Recorder) collect(t trigger) snapshot {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := snapshot{stats: make(map[string]slotStat)}
	addSlot := func(id string, s *slot) {
		selected := make([]ringEntry, 0, len(s.entries))
		for _, e := range s.entries {
			if e.severity >= t.keepMin && e.severity <= t.keepMax {
				selected = append(selected, e)
			}
		}
		out.stats[id] = slotStat{kept: len(selected), dropped: s.dropped}
		for _, e := range selected {
			out.entries = append(out.entries, snapshotEntry{entry: e, slot: id})
		}
	}
	addGlobal := func() {
		selected := make([]ringEntry, 0, len(r.global.entries))
		for _, e := range r.global.entries {
			if e.severity >= t.keepMin && e.severity <= t.keepMax {
				selected = append(selected, e)
			}
		}
		out.stats["global"] = slotStat{kept: len(selected), dropped: r.global.dropped}
		for _, e := range selected {
			out.entries = append(out.entries, snapshotEntry{entry: e, slot: "global"})
		}
	}
	switch t.scope {
	case scopeGlobal:
		addGlobal()
	case scopeID:
		if s, ok := r.byID[t.id]; ok {
			addSlot(t.id, s)
		}
	case scopeAll:
		addGlobal()
		for _, s := range r.slots {
			if s != nil {
				addSlot(s.id, s)
			}
		}
	}
	sort.SliceStable(out.entries, func(i, j int) bool {
		if out.entries[i].entry.ts == out.entries[j].entry.ts {
			return out.entries[i].entry.seq < out.entries[j].entry.seq
		}
		return out.entries[i].entry.ts < out.entries[j].entry.ts
	})
	return out
}

func (r *Recorder) prune(t trigger, snap snapshot) {
	r.mu.Lock()
	defer r.mu.Unlock()
	remove := func(entries []ringEntry) []ringEntry {
		kept := entries[:0]
		selected := make(map[uint64]struct{})
		for _, se := range snap.entries {
			if se.entry.kind == signalLog || se.entry.kind == signalSpan {
				selected[se.entry.seq] = struct{}{}
			}
		}
		for _, e := range entries {
			if _, ok := selected[e.seq]; !ok {
				kept = append(kept, e)
			}
		}
		return kept
	}
	switch t.scope {
	case scopeGlobal:
		r.global.entries = remove(r.global.entries)
	case scopeID:
		if s, ok := r.byID[t.id]; ok {
			s.entries = remove(s.entries)
		}
	case scopeAll:
		r.global.entries = remove(r.global.entries)
		for _, s := range r.slots {
			if s != nil {
				s.entries = remove(s.entries)
			}
		}
	}
}

func (r *Recorder) dump(t trigger) {
	r.dumpMu.Lock()
	if r.dumping {
		req := r.pending
		if req == nil {
			req = &queuedDump{trigger: t, done: make(chan struct{})}
			r.pending = req
		} else {
			// One pending slot coalesces overlapping triggers into the next
			// generation; the newest trigger owns that projection (d157 R4).
			req.trigger = t
		}
		r.dumpMu.Unlock()
		<-req.done
		return
	}
	r.dumping = true
	current := t
	var done chan struct{}
	r.dumpMu.Unlock()

	for {
		r.runDump(current)
		if done != nil {
			close(done)
		}
		r.dumpMu.Lock()
		req := r.pending
		if req == nil {
			r.dumping = false
			r.dumpMu.Unlock()
			return
		}
		r.pending = nil
		current = req.trigger
		done = req.done
		r.dumpMu.Unlock()
	}
}

func (r *Recorder) runDump(t trigger) {
	snap := r.collect(t)
	if err := r.writeDump(t, snap); err != nil {
		r.reportFailure("dump "+t.reason+" failed: "+err.Error(), journalField{"TRIGGER", t.reason}, journalField{journalErrorField, err.Error()})
		return
	}
	if t.prune {
		r.prune(t, snap)
	}
}

// Dump exposes a trigger for signal handlers and tests.
func (r *Recorder) Dump(t trigger) { r.dump(t) }

func (r *Recorder) Discard() { r.discard() }

func (r *Recorder) reportFailure(msg string, fields ...journalField) {
	if r.cfg.log != nil {
		r.cfg.log.warn(msg, fields...)
		return
	}
	if r.cfg.streamOut != nil {
		r.cfg.streamOut([]byte("[otel-flightrecorder] " + msg + "\n"))
	}
}

type logService struct {
	collectlogs.UnimplementedLogsServiceServer
	r *Recorder
}

func (s logService) Export(ctx context.Context, req *collectlogs.ExportLogsServiceRequest) (*collectlogs.ExportLogsServiceResponse, error) {
	return s.r.exportLogs(ctx, req)
}

type traceService struct {
	collecttrace.UnimplementedTraceServiceServer
	r *Recorder
}

func (s traceService) Export(ctx context.Context, req *collecttrace.ExportTraceServiceRequest) (*collecttrace.ExportTraceServiceResponse, error) {
	return s.r.exportTraces(ctx, req)
}

var (
	_ collectlogs.LogsServiceServer   = logService{}
	_ collecttrace.TraceServiceServer = traceService{}
	_ grpc.ServiceRegistrar           = (*grpc.Server)(nil)
)
