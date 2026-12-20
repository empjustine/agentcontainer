// metrics.go — OTLP metrics forwarding only. d157 forwards metrics and never
// retains them in the flight-recorder ring.
package main

import (
	"context"

	collectmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
)

func (r *Recorder) exportMetrics(ctx context.Context, req *collectmetrics.ExportMetricsServiceRequest) (*collectmetrics.ExportMetricsServiceResponse, error) {
	if r.cfg.forward != nil {
		go r.cfg.forward.forwardMetrics(context.WithoutCancel(ctx), cloneMetricsRequest(req))
	}
	return &collectmetrics.ExportMetricsServiceResponse{}, nil
}

type metricsService struct {
	collectmetrics.UnimplementedMetricsServiceServer
	r *Recorder
}

func (s metricsService) Export(ctx context.Context, req *collectmetrics.ExportMetricsServiceRequest) (*collectmetrics.ExportMetricsServiceResponse, error) {
	return s.r.exportMetrics(ctx, req)
}

var _ collectmetrics.MetricsServiceServer = metricsService{}
