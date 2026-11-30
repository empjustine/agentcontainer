package main

// dialbudget_test.go — d270's relay budget: one connection per 15 ms, six live
// tunnel sessions, and a seventh request that waits instead of dialing. The
// access-record cases live beside the session-record ones in
// observability_test.go.

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestDialBudgetPacesEveryConnection: the pace is a floor on the gap between
// TCP connections, so N dials cannot leave faster than N-1 intervals. The
// assertion is on the whole run rather than one gap: a scheduler delay may
// stretch a gap, never shorten the total below the floor.
func TestDialBudgetPacesEveryConnection(t *testing.T) {
	budget := newDialBudget()
	inner := dialFunc(func(context.Context, string, string) (net.Conn, error) { return nil, errTestDialReached })
	paced := budget.dial(inner)

	const dials = 4
	start := time.Now()
	for range dials {
		if _, err := paced(t.Context(), "tcp", "127.0.0.1:1"); err == nil {
			t.Fatal("the fake dial must not report a connection")
		}
	}
	if elapsed, floor := time.Since(start), (dials-1)*relayDialInterval; elapsed < floor {
		t.Fatalf("%d dials left in %s, faster than the %s floor", dials, elapsed, floor)
	}
}

// TestDialBudgetAbandonsAPacedWait: a caller that gives up stops the wait
// instead of dialing a connection its request no longer needs.
func TestDialBudgetAbandonsAPacedWait(t *testing.T) {
	budget := newDialBudget()
	inner := dialFunc(func(context.Context, string, string) (net.Conn, error) { return nil, errTestDialReached })
	paced := budget.dial(inner)

	// The first dial claims "now"; the second reserves a slot one interval
	// ahead, which is the one this test cancels.
	if _, err := paced(t.Context(), "tcp", "127.0.0.1:1"); err == nil {
		t.Fatal("the fake dial must not report a connection")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := paced(ctx, "tcp", "127.0.0.1:1"); err == nil {
		t.Fatal("a cancelled wait must fail, not dial")
	} else if !strings.Contains(err.Error(), "context canceled") {
		t.Fatalf("cancelled wait error = %v, want the context error", err)
	}
}

// TestDialBudgetHoldsSixLiveTunnels: the cap admits six and makes the seventh
// wait on its context; freeing one admits the waiter.
func TestDialBudgetHoldsSixLiveTunnels(t *testing.T) {
	budget := newDialBudget()
	for i := range relayDialInFlight {
		if err := budget.acquire(t.Context()); err != nil {
			t.Fatalf("slot %d: %v", i, err)
		}
	}
	if got := len(budget.live); got != relayDialInFlight {
		t.Fatalf("live slots = %d, want %d", got, relayDialInFlight)
	}

	waitCtx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
	if err := budget.acquire(waitCtx); err == nil {
		t.Fatal("a seventh tunnel was admitted past the cap")
	}
	cancel()

	budget.release()
	if err := budget.acquire(t.Context()); err != nil {
		t.Fatalf("the slot freed by a closed tunnel was not reusable: %v", err)
	}
}

// TestBudgetedStreamReturnsItsSlotOnce: the slot is returned by Close, which
// every tunnel path reaches, and a second Close must not hand it back twice.
func TestBudgetedStreamReturnsItsSlotOnce(t *testing.T) {
	budget := newDialBudget()
	for i := range relayDialInFlight {
		if err := budget.acquire(t.Context()); err != nil {
			t.Fatalf("slot %d: %v", i, err)
		}
	}
	stream := &budgetedStream{
		tunnelStream: newStubStream(strings.Repeat("ab", 16)),
		release:      budget.release,
	}
	_ = stream.Close()
	_ = stream.Close()
	if got := len(budget.live); got != relayDialInFlight-1 {
		t.Fatalf("live slots after one stream closed twice = %d, want %d", got, relayDialInFlight-1)
	}
}

// TestOpenTunnelReturnsItsSlotOnFailure: a tunnel that never opens still gives
// its slot back, so a peer that is down cannot permanently consume the budget.
func TestOpenTunnelReturnsItsSlotOnFailure(t *testing.T) {
	u, err := url.Parse("ws://127.0.0.1:1" + tunnelPath) // nothing listens: the ladder fails at its first rung
	if err != nil {
		t.Fatal(err)
	}
	node := newRelayNode(relayConfig{tunnelURL: u})
	for i := range relayDialInFlight + 1 {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		if _, err := node.openTunnel(ctx, "upstream.test:443"); err == nil {
			cancel()
			t.Fatal("openTunnel reached a closed port")
		}
		cancel()
		if got := len(node.budget.live); got != 0 {
			t.Fatalf("attempt %d left %d slot(s) held", i+1, got)
		}
	}
}

// TestRelayCapsLiveTunnelsAtSix is d270 end to end: six CONNECTs hold their
// tunnels open, the seventh is not answered while they run, and it is admitted
// once one ends. The upstream blocks until the test releases it, so the six
// sessions are live for as long as the assertion needs them.
func TestRelayCapsLiveTunnelsAtSix(t *testing.T) {
	release := make(chan struct{})
	var releaseOnce sync.Once
	t.Cleanup(func() { releaseOnce.Do(func() { close(release) }) })
	upstream := newHTTPServer(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		<-release
		_, _ = io.WriteString(w, "held")
	}))
	exit := tunnelTestServer(t, upstream)
	// wss at the edge (a cleartext ws:// endpoint needs -insecure-exit, d171);
	// ALPN http/1.1, so the ladder settles on the websocket carrier.
	front := newTLSFront(t, exit, false)
	httpAddr, stop := wireRelayNode(t, front.URL+tunnelPath)
	defer stop()

	target := net.JoinHostPort(testTargetAlias, strconv.Itoa(int(portOf(t, upstream.Listener.Addr().String()))))
	connect := func(conn net.Conn) {
		t.Helper()
		mustWrite(t, conn, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n\r\n")
		br := bufio.NewReader(conn)
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		status, err := br.ReadString('\n')
		if err != nil || !strings.Contains(status, " 200 ") {
			t.Fatalf("CONNECT: %q err=%v", status, err)
		}
		_ = conn.SetReadDeadline(time.Time{})
	}

	held := make([]net.Conn, 0, relayDialInFlight)
	for range relayDialInFlight {
		conn := rawDial(t, httpAddr)
		connect(conn)
		// A request in flight is what keeps each upstream handler parked in
		// <-release; the tunnel is live either way, but this makes the six
		// sessions real traffic rather than six idle pipes.
		mustWrite(t, conn, "GET /held HTTP/1.1\r\nHost: local.test\r\nConnection: close\r\n\r\n")
		held = append(held, conn)
	}
	defer func() {
		for _, conn := range held {
			_ = conn.Close()
		}
	}()

	seventh := rawDial(t, httpAddr)
	defer seventh.Close()
	mustWrite(t, seventh, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n\r\n")
	seventhReader := bufio.NewReader(seventh)
	_ = seventh.SetReadDeadline(time.Now().Add(400 * time.Millisecond))
	if status, err := seventhReader.ReadString('\n'); err == nil {
		t.Fatalf("the seventh CONNECT was answered while six tunnels were live: %q", status)
	}

	// Ending the upstream's six handlers completes their responses, and the
	// one client that closes its tunnel is what turns the first of those into
	// a finished session: a CONNECT tunnel closes only when BOTH directions
	// have, so the client's half-close is the event the seventh request is
	// waiting for (VPN-R18's half-close rule, unchanged by d270).
	releaseOnce.Do(func() { close(release) })
	_ = held[0].Close()
	_ = seventh.SetReadDeadline(time.Now().Add(10 * time.Second))
	status, err := seventhReader.ReadString('\n')
	if err != nil || !strings.Contains(status, " 200 ") {
		t.Fatalf("the seventh CONNECT was never admitted: %q err=%v", status, err)
	}
}

// deadlineWatch records every deadline a door arms. The SOCKS door arms one
// absolute deadline at entry and must re-arm it after the budget's unbounded
// wait (d270); the recorded sequence is the only way to see that without
// holding a test open for the whole handshake window.
type deadlineWatch struct {
	net.Conn
	mu    sync.Mutex
	armed []time.Time
}

func (w *deadlineWatch) SetDeadline(at time.Time) error {
	w.mu.Lock()
	w.armed = append(w.armed, at)
	w.mu.Unlock()
	return w.Conn.SetDeadline(at)
}

func (w *deadlineWatch) deadlines() []time.Time {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]time.Time(nil), w.armed...)
}

// TestSOCKSRearmsItsDeadlineAfterTheBudgetWait is the regression guard for the
// one door that armed an absolute deadline before the budget could make it
// wait: the tunnel opens, and without the re-arm the SOCKS reply is written
// against an expired deadline, throwing away exactly the exit connection the
// budget exists to save.
func TestSOCKSRearmsItsDeadlineAfterTheBudgetWait(t *testing.T) {
	upstream := newChainUpstream(t)
	upPort := portOf(t, upstream.Listener.Addr().String())
	exit := tunnelTestServer(t, upstream)
	front := newTLSFront(t, exit, false)

	writeTestRelayJSON(t, front.URL+tunnelPath)
	t.Setenv(envClientLabel, "socks-deadline")
	cfg, err := relayConfigFromEnv(freeLoopbackAddr(t), freeLoopbackAddr(t), "", false, false)
	if err != nil {
		t.Fatalf("relayConfigFromEnv: %v", err)
	}
	node := newRelayNode(cfg)

	server, client := net.Pipe()
	defer client.Close()
	watch := &deadlineWatch{Conn: server}
	go node.handleSOCKS(t.Context(), watch)

	// RFC 1928: no-auth greeting, then CONNECT to a domain the suite resolves
	// to the loopback upstream.
	mustWrite(t, client, "\x05\x01\x00")
	greeting := make([]byte, 2)
	if _, err := io.ReadFull(client, greeting); err != nil {
		t.Fatalf("greeting: %v", err)
	}
	target := testTargetAlias + ":" + strconv.Itoa(int(upPort))
	request := make([]byte, 0, 5+len(testTargetAlias)+2)
	request = append(request, socksVersion, 1, 0, 3, byte(len(testTargetAlias)))
	request = append(request, testTargetAlias...)
	request = append(request, byte(upPort>>8), byte(upPort))
	mustWrite(t, client, string(request))

	reply := make([]byte, 10)
	_ = client.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, err := io.ReadFull(client, reply); err != nil {
		t.Fatalf("SOCKS reply after the tunnel opened: %v (target %s)", err, target)
	}
	if reply[1] != 0x00 {
		t.Fatalf("SOCKS reply = %#x, want 0x00 success", reply[1])
	}

	// The clear that hands the socket to the relay runs just after the reply
	// the client already holds, so give the door a beat to reach it.
	var armed []time.Time
	for deadline := time.Now().Add(2 * time.Second); ; {
		armed = watch.deadlines()
		if len(armed) >= 3 || time.Now().After(deadline) {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if len(armed) < 3 {
		t.Fatalf("the door armed %d deadline(s) %v, want entry, re-arm and the clear", len(armed), armed)
	}
	if armed[1].IsZero() || !armed[1].After(armed[0]) {
		t.Fatalf("the second deadline %v did not re-arm the entry one %v", armed[1], armed[0])
	}
	if !armed[len(armed)-1].IsZero() {
		t.Fatalf("the door never cleared its deadline for the relay: %v", armed[len(armed)-1])
	}
}

// errTestDialReached is the fake dial's "the budget was paid, the network is
// not this test's subject" signal.
var errTestDialReached = &testDialReachedError{}

type testDialReachedError struct{}

func (*testDialReachedError) Error() string { return "fake dial reached" }
