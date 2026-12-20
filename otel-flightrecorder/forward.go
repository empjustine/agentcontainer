// forward.go — optional OTLP pass-through (docs/d157 R13).
//
// WHY the forward runs before the ring and off the request's goroutine: a
// recorder in front of a collector must never delay or fail the live path.
package main

import (
	"context"
	"fmt"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collectmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

type forwarder struct {
	conn    *grpc.ClientConn
	logs    collectlogs.LogsServiceClient
	traces  collecttrace.TraceServiceClient
	metrics collectmetrics.MetricsServiceClient
	logf    func(string)
}

func newForwarder(endpoint string, logf func(string)) (*forwarder, error) {
	conn, err := grpc.NewClient(endpoint, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return nil, err
	}
	return &forwarder{
		conn:    conn,
		logs:    collectlogs.NewLogsServiceClient(conn),
		traces:  collecttrace.NewTraceServiceClient(conn),
		metrics: collectmetrics.NewMetricsServiceClient(conn),
		logf:    logf,
	}, nil
}

func (f *forwarder) close() {
	if f != nil && f.conn != nil {
		_ = f.conn.Close()
	}
}

func (f *forwarder) forwardLogs(parent context.Context, req *collectlogs.ExportLogsServiceRequest) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	if _, err := f.logs.Export(ctx, req); err != nil && f.logf != nil {
		f.logf(fmt.Sprintf("[otel-flightrecorder] upstream logs export: %v", err))
	}
}

func (f *forwarder) forwardTraces(parent context.Context, req *collecttrace.ExportTraceServiceRequest) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	if _, err := f.traces.Export(ctx, req); err != nil && f.logf != nil {
		f.logf(fmt.Sprintf("[otel-flightrecorder] upstream traces export: %v", err))
	}
}

func (f *forwarder) forwardMetrics(parent context.Context, req *collectmetrics.ExportMetricsServiceRequest) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	if _, err := f.metrics.Export(ctx, req); err != nil && f.logf != nil {
		f.logf(fmt.Sprintf("[otel-flightrecorder] upstream metrics export: %v", err))
	}
}
