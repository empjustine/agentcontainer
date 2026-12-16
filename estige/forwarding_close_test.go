// forwarding_close_test.go — close signalling over the raw TCP -L listener
// (docs/d144): the shared relay() pump must turn a TCP FIN into CLOSE and a
// TCP reset into ABORT, with no carrier break at the exit (d271).
package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestLocalForwardTCPHalfCloseSendsCloseFrame(t *testing.T) {
	ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	upPort := portOf(t, ln.Addr().String())
	readEnd := make(chan error, 1)
	writeDone := make(chan error, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		req := make([]byte, len("hello"))
		if _, err := io.ReadFull(conn, req); err != nil {
			readEnd <- err
			return
		}
		var one [1]byte
		_, err = conn.Read(one[:])
		readEnd <- err
		if !errors.Is(err, io.EOF) {
			writeDone <- err
			return
		}
		// The client half-closed its write side (FIN -> CLOSE); the target may
		// still answer before closing in the other direction.
		_, err = conn.Write([]byte("world"))
		writeDone <- err
	}()

	fwdPort := freePort(t)
	httpAddr, logBuf := wireForwardFixture(t, upPort, []forwardSpec{{
		bind: "127.0.0.1", port: fwdPort, host: testTargetAlias, dest: upPort,
	}})
	_ = httpAddr

	conn := rawDial(t, net.JoinHostPort("127.0.0.1", strconv.Itoa(int(fwdPort))))
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	mustWrite(t, conn, "hello")
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		t.Fatalf("forward conn is %T, want *net.TCPConn", conn)
	}
	if err := tcp.CloseWrite(); err != nil {
		t.Fatalf("half-close client write: %v", err)
	}
	reply, err := io.ReadAll(bufio.NewReader(conn))
	if err != nil {
		t.Fatalf("read forward reply: %v", err)
	}
	if string(reply) != "world" {
		t.Fatalf("reply = %q, want %q", reply, "world")
	}
	_ = conn.Close()

	select {
	case err := <-readEnd:
		if !errors.Is(err, io.EOF) {
			t.Fatalf("target read after client half-close = %v, want EOF (CLOSE)", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("target never saw the client's clean half-close")
	}
	select {
	case err := <-writeDone:
		if err != nil {
			t.Fatalf("target write after the half-close: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("target never finished its reply")
	}

	waitForLog(t, logBuf, "role=exit event=close")
	waitForLog(t, logBuf, "role=relay event=close")
	dumped := logBuf.String()
	if strings.Contains(dumped, "carrier lost") {
		t.Fatalf("a clean TCP half-close looked like a carrier break:\n%s", dumped)
	}
	if !strings.Contains(dumped, "outcome=closed") {
		t.Fatalf("a clean TCP half-close was not recorded as clean:\n%s", dumped)
	}
}

func TestLocalForwardTCPResetSendsAbort(t *testing.T) {
	ln, err := new(net.ListenConfig).Listen(context.Background(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	upPort := portOf(t, ln.Addr().String())
	targetEnded := make(chan error, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		req := make([]byte, len("hello"))
		if _, err := io.ReadFull(conn, req); err != nil {
			targetEnded <- err
			return
		}
		chunk := bytes.Repeat([]byte("x"), 4096)
		for {
			if _, err := conn.Write(chunk); err != nil {
				targetEnded <- err
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()

	fwdPort := freePort(t)
	_, logBuf := wireForwardFixture(t, upPort, []forwardSpec{{
		bind: "127.0.0.1", port: fwdPort, host: testTargetAlias, dest: upPort,
	}})

	conn := rawDial(t, net.JoinHostPort("127.0.0.1", strconv.Itoa(int(fwdPort))))
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	mustWrite(t, conn, "hello")
	prefix := make([]byte, 1024)
	if _, err := io.ReadFull(conn, prefix); err != nil {
		t.Fatalf("reading forwarded stream prefix: %v", err)
	}
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		t.Fatalf("forward conn is %T, want *net.TCPConn", conn)
	}
	if err := tcp.SetLinger(0); err != nil {
		t.Fatalf("set linger 0: %v", err)
	}
	if err := conn.Close(); err != nil {
		t.Fatalf("close client: %v", err)
	}

	select {
	case err := <-targetEnded:
		if err == nil || errors.Is(err, io.EOF) || errors.Is(err, net.ErrClosed) {
			t.Fatalf("target end = %v, want an aborted connection error", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("exit did not reset the target after the forwarded client reset")
	}
	waitForLog(t, logBuf, "role=exit event=close")
	dumped := logBuf.String()
	if !strings.Contains(dumped, "outcome=peer-abort") ||
		!strings.Contains(dumped, "the peer aborted the session (local-error)") {
		t.Fatalf("the exit did not record the relay's abort:\n%s", dumped)
	}
	if strings.Contains(dumped, "carrier lost") {
		t.Fatalf("the abort was mistaken for a carrier break:\n%s", dumped)
	}
}
