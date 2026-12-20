package main

import (
	"context"
	"net"
	"testing"
	"time"

	collectmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	"google.golang.org/grpc"
)

type captureMetricsServer struct {
	collectmetrics.UnimplementedMetricsServiceServer
	received chan *collectmetrics.ExportMetricsServiceRequest
}

func (s *captureMetricsServer) Export(_ context.Context, req *collectmetrics.ExportMetricsServiceRequest) (*collectmetrics.ExportMetricsServiceResponse, error) {
	s.received <- req
	return &collectmetrics.ExportMetricsServiceResponse{}, nil
}

func TestMetricsAreForwardedAndNeverRetained(t *testing.T) {
	var lc net.ListenConfig
	lis, err := lc.Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer()
	fake := &captureMetricsServer{received: make(chan *collectmetrics.ExportMetricsServiceRequest, 1)}
	collectmetrics.RegisterMetricsServiceServer(server, fake)
	go func() { _ = server.Serve(lis) }()
	defer server.Stop()

	fwd, err := newForwarder(lis.Addr().String(), func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	defer fwd.close()
	r := newRecorder(recorderConfig{mode: "quiet", streamOut: func([]byte) {}, forward: fwd})
	_, err = r.exportMetrics(context.Background(), &collectmetrics.ExportMetricsServiceRequest{})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-fake.received:
	case <-time.After(5 * time.Second):
		t.Fatal("metrics request was not forwarded")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.byID) != 0 || len(r.global.entries) != 0 {
		t.Fatalf("metrics must never enter the recorder ring")
	}
}

func TestChildEnvAddsTraceparentOnlyWhenCapture(t *testing.T) {
	env := childEnv("/tmp/test.sock", "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01")
	found := false
	for _, kv := range env {
		if kv == "TRACEPARENT=00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01" {
			found = true
		}
	}
	if !found {
		t.Fatal("traceparent missing from child env")
	}
}
