// otel-flightrecorder — the supervisor and standard OTLP front end d157
// specifies. It accepts OTLP logs/traces over a per-run Unix socket, keeps a
// bounded fair-share ring keyed by trace id, and writes a projection on fault.
package main

import (
	"context"
	"flag"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	collectlogs "go.opentelemetry.io/proto/otlp/collector/logs/v1"
	collectmetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collecttrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"
)

var version = "dev"

type options struct {
	exec         bool
	captureJSONL bool
	dumpDir      string
	dumpTo       string
	mode         string
	upstream     string
	maxSlots     int
	perSlot      int
	keepDumps    int
	writeBudget  time.Duration
	showVersion  bool
	command      []string
}

func parseArgs(args []string) (options, error) {
	var o options
	fs := flag.NewFlagSet("otel-flightrecorder", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	fs.BoolVar(&o.exec, "exec", false, "run and supervise the command after --")
	fs.BoolVar(&o.captureJSONL, "capture-jsonl", false, "capture child stdout/stderr, parse d151 JSONL records into OTLP logs, pass other lines through")
	fs.StringVar(&o.dumpDir, "dump-dir", "", "directory for dump files (empty writes to stderr)")
	fs.StringVar(&o.dumpTo, "dump-to", "", "dump destination: \"stderr\" or a directory path")
	fs.StringVar(&o.mode, "mode", "quiet", "emission mode: live (relay as records arrive) or quiet (hold until a trigger)")
	fs.StringVar(&o.upstream, "upstream", "", "optional OTLP/gRPC upstream endpoint host:port")
	fs.IntVar(&o.maxSlots, "slots", 1024, "maximum correlation-id slots")
	fs.IntVar(&o.perSlot, "records-per-slot", 64, "records retained per slot and in the global ring")
	fs.IntVar(&o.keepDumps, "keep-dumps", 10, "most recent dump files retained")
	fs.DurationVar(&o.writeBudget, "write-timeout", 2*time.Second, "bounded write budget for one dump")
	fs.BoolVar(&o.showVersion, "version", false, "print the version and exit")
	fs.Usage = func() {
		_, _ = fmt.Fprintln(fs.Output(), "usage: otel-flightrecorder --exec [flags] -- <command> [args...]")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return o, err
	}
	o.command = fs.Args()
	if o.dumpTo != "" && o.dumpTo != stderrName {
		o.dumpDir = o.dumpTo
	}
	return o, nil
}

func main() {
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	o, err := parseArgs(args)
	if err != nil {
		return 64
	}
	if o.showVersion {
		fmt.Printf("otel-flightrecorder %s\n", version)
		return 0
	}
	if !o.exec || len(o.command) == 0 {
		fmt.Fprintln(os.Stderr, "otel-flightrecorder: --exec requires a command after --")
		return 64
	}
	dumpToFile := o.dumpDir != "" && o.dumpTo != stderrName
	rec := newRecorder(recorderConfig{
		maxSlots:    o.maxSlots,
		perSlot:     o.perSlot,
		dumpDir:     o.dumpDir,
		dumpToFile:  dumpToFile,
		keepDumps:   o.keepDumps,
		writeBudget: o.writeBudget,
		mode:        o.mode,
		streamOut:   func(b []byte) { _, _ = os.Stderr.Write(b) },
	})
	var fwd *forwarder
	if o.upstream != "" {
		fwd, err = newForwarder(o.upstream, func(s string) { fmt.Fprintln(os.Stderr, s) })
		if err != nil {
			fmt.Fprintf(os.Stderr, "[otel-flightrecorder] upstream: %v\n", err)
			return 64
		}
		defer fwd.close()
		rec.cfg.forward = fwd
	}
	var capture *jsonlCapture
	if o.captureJSONL {
		capture, err = newJSONLCapture(rec, o.command)
		if err != nil {
			fmt.Fprintf(os.Stderr, "[otel-flightrecorder] capture: %v\n", err)
			return 1
		}
	}

	runDir, err := os.MkdirTemp("", "otel-flightrecorder-run-*")
	if err != nil {
		fmt.Fprintf(os.Stderr, "[otel-flightrecorder] socket dir: %v\n", err)
		return 1
	}
	defer func() { _ = os.RemoveAll(runDir) }()
	sockPath := filepath.Join(runDir, "otlp.sock")
	var lc net.ListenConfig
	lis, err := lc.Listen(context.Background(), "unix", sockPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[otel-flightrecorder] listen: %v\n", err)
		return 1
	}
	grpcServer := grpc.NewServer()
	collectlogs.RegisterLogsServiceServer(grpcServer, logService{r: rec})
	collectmetrics.RegisterMetricsServiceServer(grpcServer, metricsService{r: rec})
	collecttrace.RegisterTraceServiceServer(grpcServer, traceService{r: rec})
	go func() { _ = grpcServer.Serve(lis) }()

	cmd := exec.CommandContext(context.Background(), o.command[0], o.command[1:]...)
	cmd.Stdin = os.Stdin
	cmd.Env = childEnv(sockPath, traceparentOf(capture))
	var captureOut, captureErr, captureOutW, captureErrW *os.File
	if capture != nil {
		if captureOut, captureOutW, err = os.Pipe(); err != nil {
			fmt.Fprintf(os.Stderr, "[otel-flightrecorder] capture stdout: %v\n", err)
			grpcServer.Stop()
			return 1
		}
		if captureErr, captureErrW, err = os.Pipe(); err != nil {
			_ = captureOut.Close()
			_ = captureOutW.Close()
			fmt.Fprintf(os.Stderr, "[otel-flightrecorder] capture stderr: %v\n", err)
			grpcServer.Stop()
			return 1
		}
		cmd.Stdout, cmd.Stderr = captureOutW, captureErrW
	} else {
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	}
	started := time.Now()
	if err := cmd.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "[otel-flightrecorder] start %s: %v\n", o.command[0], err)
		if capture != nil {
			_ = captureOut.Close()
			_ = captureErr.Close()
			_ = captureOutW.Close()
			_ = captureErrW.Close()
		}
		grpcServer.Stop()
		return 127
	}
	var captureWG sync.WaitGroup
	if capture != nil {
		_ = captureOutW.Close()
		_ = captureErrW.Close()
		captureWG.Add(2)
		go func() {
			defer captureWG.Done()
			capture.consume(captureOut, os.Stdout)
		}()
		go func() {
			defer captureWG.Done()
			capture.consume(captureErr, os.Stderr)
		}()
	}

	done := make(chan struct{})
	var terminating atomic.Bool
	sigs := make(chan os.Signal, 4)
	signal.Notify(sigs, syscall.SIGINT, syscall.SIGTERM, syscall.SIGQUIT, syscall.SIGHUP, syscall.SIGUSR1)
	go func() {
		for {
			select {
			case sig := <-sigs:
				if sig == syscall.SIGUSR1 {
					rec.Dump(trigger{reason: "signal-usr1", scope: scopeAll, keepMin: 0, keepMax: 24, prune: false})
					continue
				}
				name := signalName(sig)
				rec.Dump(trigger{reason: "signal-" + name, scope: scopeAll, keepMin: 0, keepMax: 24, prune: true})
				if sig == syscall.SIGINT || sig == syscall.SIGTERM || sig == syscall.SIGQUIT || sig == syscall.SIGHUP {
					terminating.Store(true)
				}
				if cmd.Process != nil {
					_ = cmd.Process.Signal(sig)
				}
			case <-done:
				return
			}
		}
	}()
	waitErr := cmd.Wait()
	signal.Stop(sigs)
	close(done)
	code := exitCode(cmd.ProcessState)
	if capture != nil {
		captureWG.Wait()
		_ = captureOut.Close()
		_ = captureErr.Close()
		capture.recordSpan(started, code)
	}

	stopServer := func() {
		finished := make(chan struct{})
		go func() { grpcServer.GracefulStop(); close(finished) }()
		select {
		case <-finished:
		case <-time.After(2 * time.Second):
			grpcServer.Stop()
		}
	}
	stopServer()

	state := cmd.ProcessState
	if code != 0 || !state.Success() {
		if !terminating.Load() {
			rec.Dump(trigger{reason: "child-failure", scope: scopeAll, keepMin: 0, keepMax: 24, prune: true})
		}
	} else {
		rec.Discard()
	}
	if waitErr != nil && state == nil {
		fmt.Fprintf(os.Stderr, "[otel-flightrecorder] wait: %v\n", waitErr)
		return 1
	}
	return code
}

func traceparentOf(capture *jsonlCapture) string {
	if capture == nil {
		return ""
	}
	return capture.traceparent()
}

func childEnv(sockPath string, traceparent string) []string {
	drop := []string{
		"OTEL_EXPORTER_OTLP_ENDPOINT=",
		"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=",
		"OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=",
		"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=",
		"OTEL_EXPORTER_OTLP_PROTOCOL=",
		"OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=",
		"OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=",
		"OTEL_EXPORTER_OTLP_INSECURE=",
		"OTEL_EXPORTER_OTLP_TRACES_INSECURE=",
		"OTEL_EXPORTER_OTLP_LOGS_INSECURE=",
	}
	if traceparent != "" {
		drop = append(drop, "TRACEPARENT=")
	}
	env := make([]string, 0, len(os.Environ())+4)
	for _, kv := range os.Environ() {
		skip := false
		for _, prefix := range drop {
			if strings.HasPrefix(kv, prefix) {
				skip = true
				break
			}
		}
		if !skip {
			env = append(env, kv)
		}
	}
	env = append(env,
		"OTEL_EXPORTER_OTLP_ENDPOINT=unix://"+sockPath,
		"OTEL_EXPORTER_OTLP_PROTOCOL=grpc",
		"OTEL_EXPORTER_OTLP_INSECURE=true",
	)
	if traceparent != "" {
		env = append(env, "TRACEPARENT="+traceparent)
	}
	return env
}

func exitCode(state *os.ProcessState) int {
	if state == nil {
		return 1
	}
	if code := state.ExitCode(); code >= 0 {
		return code
	}
	if ws, ok := state.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		return 128 + int(ws.Signal())
	}
	return 1
}

func signalName(sig os.Signal) string {
	switch sig {
	case syscall.SIGINT:
		return "int"
	case syscall.SIGTERM:
		return "term"
	case syscall.SIGQUIT:
		return "quit"
	case syscall.SIGHUP:
		return "hup"
	default:
		return "signal"
	}
}

// pass-through clone helpers used by the OTLP services.
func cloneLogsRequest(req *collectlogs.ExportLogsServiceRequest) *collectlogs.ExportLogsServiceRequest {
	cloned, _ := proto.Clone(req).(*collectlogs.ExportLogsServiceRequest)
	return cloned
}

func cloneTracesRequest(req *collecttrace.ExportTraceServiceRequest) *collecttrace.ExportTraceServiceRequest {
	cloned, _ := proto.Clone(req).(*collecttrace.ExportTraceServiceRequest)
	return cloned
}

func cloneMetricsRequest(req *collectmetrics.ExportMetricsServiceRequest) *collectmetrics.ExportMetricsServiceRequest {
	cloned, _ := proto.Clone(req).(*collectmetrics.ExportMetricsServiceRequest)
	return cloned
}
