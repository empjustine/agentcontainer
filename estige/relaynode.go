// relaynode.go — the relay node (docs/d088; installed as
// estige-relay.service or the Termux runit service since the packaging change
// retired the POSIX launchers): the loopback-only local proxy
// feeding one authenticated tunnel
// (docs/d073 §7: VPN-R23..R27, §5.1: VPN-R11).
//
// WHY the relay node never terminates TLS (VPN-R25): TLS payloads are
// byte pumped between a loopback socket and the tunnel — the application's
// TLS handshake passes through untouched and lands on the target's own
// certificate, verified by the application itself (VPN-R29). The one
// payload class the relay does parse is cleartext http/ws at the loopback
// surface (forward.go, docs/d103): there is no TLS in it to pass through.
// Nothing here may grow a "trust the proxy" or certificate-parsing feature
// for the classes that DO carry TLS — the relay holds no certificate for
// any target and validates none (VPN-R25's fence, d103's terms).
//
// Fail-closed is structural (VPN-R26): no credential or unparsable config
// means runRelayNode returns BEFORE binding any listener, every tunnel use
// — CONNECT, the SOCKS command, the cleartext forward — opens the tunnel
// first (no surface has a code path that dials the target directly), and a
// refused tunnel answers the application locally — the kill switch is the
// only behavior.
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// envClientLabel is declared with the rest of the process env surface in
// main.go and keeps the tunnel protocol's own name for the HELLO label (the
// tunnel's client end), not the node name — docs/d088 renames deployments,
// not wire fields. The endpoint, identity and pairing come from the store
// (d236), never from the environment.

const (
	healthPath        = "/healthz"
	socksVersion      = 5
	socksNoAuth       = 0
	socksAuthUserPass = 2 // RFC 1929 username/password, single-use wrapper mode (d304)
	// SOCKS handshake phases are bounded before a tunnel exists (VPN-R39's
	// "bound everything" applied to the local surface).
	socksHandshakeTimeout = 10 * time.Second
)

// relayConfig is the relay node's full input surface; validate() is the one
// place that decides it is safe to bind.
type relayConfig struct {
	tunnelURL *url.URL
	label     string
	// store is the v5 identity, the peers it may dial and the endpoint of the
	// one this process dials — the whole credential surface (d236/d268).
	store *relayStore
	// peerName and peerCerts are the selected exit's principal name and every
	// certificate its store rows pin for that name: a staged rotation overlaps
	// two rows and either may be presented (d133).
	peerName  string
	peerCerts []*x509.Certificate
	// admission is the same set as a trust map, built once so response
	// verification does not rebuild it per window.
	admission  admissionTrust
	selfDER    []byte
	replay     *nonceRing       // exit proofs already consumed on this relay
	proxyAddr  string           // HTTP CONNECT listener (must be loopback, VPN-R23)
	socksAddr  string           // SOCKS5 listener (must be loopback, VPN-R23)
	chain      *chainProxy      // optional upstream chain for the tunnel leg (docs/d094)
	credential *chainCredential // single-use wrapper credential; nil = trusted-machine server mode (d304)
	// refuseIPTargets is the relay's strict door (d242): off by default, so an
	// address target passes to the exit's policy; on, the address form is
	// refused at the door before a tunnel exists. The guaranteed-bogon
	// refusal answers first either way.
	refuseIPTargets bool
	// insecureExit is docs/d171's one switch for both degraded relay->exit
	// postures: skip certificate verification and accept a cleartext
	// tunnel URL. Off means https/wss verifies and ws:// is refused at
	// config time, before any listener binds.
	insecureExit bool
	// forwards is the -L listener set (docs/d144), parsed from argv by
	// main before this config is built. Empty means no forwarding.
	forwards []forwardSpec
	// proxyListen is the one seam on the relay's listen path: nil in every
	// production assembly (relayConfigFromEnv leaves it unset and the relay
	// binds cfg.proxyAddr itself). A test that needs to drive Serve's own
	// death — the serve-error arm of runRelayNode's select — hands in a
	// listener it holds, because closing it is the only way Serve returns
	// while the context is still live. The same test style already sets
	// forwards directly.
	proxyListen net.Listener
	socksListen net.Listener
}

// channelHeaders mints one fresh blind proof and pins the paired exit's
// certificate for one HTTP exchange.
func (c *relayConfig) channelHeaders() (http.Header, []byte, error) {
	if c.store == nil {
		return nil, nil, errors.New("v5 store is not loaded")
	}
	return channelRequestHeaders(c.store.Private, c.store.Principal, c.peerName, c.selfDER)
}

// h2Posture values: the zero value is "not yet discovered".
const (
	h2PostureUnknown int32 = iota
	h2PostureUnbounded
	h2PostureWindowed
)

// relayConfigFromEnv assembles the config from the flag values, the store and
// the environment. Nothing else may configure the relay node (one path, no
// scattered defaults — d072's lesson applied).
//
// The dialed endpoint is the selected exit row's own (`parseStoreEndpoint`
// normalizes it once to the canonical ws/wss every carrier branches on, docs/d090
// §1); the environment contributes only the optional log label.
//
// refuseIPTargets rides as a parameter rather than the environment because it
// is argv — the same side of the ledger as d145's relay-side flags, and a
// switch this load-bearing must be visible in the process's own command
// line (d163).
func relayConfigFromEnv(proxyAddr, socksAddr, exitName string, refuseIPTargets, insecureExit bool) (relayConfig, error) {
	var cfg relayConfig
	root, err := storeRoot()
	if err != nil {
		return cfg, fmt.Errorf("relay store: %w", err)
	}
	store, err := loadRelayStore(root)
	if err != nil {
		return cfg, fmt.Errorf("relay store: %w", err)
	}
	peerName, peerCerts, storedEndpoint, err := store.selectExit(exitName)
	if err != nil {
		return cfg, err
	}
	endpoint, err := parseStoreEndpoint(storedEndpoint)
	if err != nil {
		return cfg, fmt.Errorf("endpoint: %w", err)
	}
	cfg.store = store
	cfg.tunnelURL = endpoint
	cfg.peerName = peerName
	cfg.peerCerts = peerCerts
	cfg.admission = admissionTrust{peerName: pinCerts(peerCerts)}
	cfg.selfDER = store.SelfDER
	cfg.replay = newNonceRing(replayRingSize)
	cfg.label = os.Getenv(envClientLabel)
	cfg.proxyAddr = proxyAddr
	cfg.socksAddr = socksAddr
	cfg.refuseIPTargets = refuseIPTargets
	cfg.insecureExit = insecureExit
	// docs/d171: a cleartext tunnel leg is a degraded posture, legal only
	// under the switch. Refusing here — before any bind — is VPN-R26's
	// fail-closed shape, and it closes the loophole where ws:// was
	// accepted with no warning unless a chain proxy happened to be set.
	if cfg.tunnelURL.Scheme == schemeWS && !insecureExit {
		return relayConfig{}, errors.New("relay.json names a cleartext ws:// endpoint; start the relay with -insecure-exit to accept it (docs/d171)")
	}
	// The chain env is read HERE, with the rest of the one config path:
	// bad proxy config must refuse startup before any bind (VPN-R26).
	cfg.chain, err = relayChainFromEnv(cfg.tunnelURL)
	if err != nil {
		return relayConfig{}, err
	}
	// The chain and the listeners share one env surface: an ambient spelling
	// already naming the listener we are about to bind would dial a loop.
	// Refuse before any bind, with the old launcher's exit status (docs/d095).
	if err := refuseSelfChain(cfg.proxyAddr, cfg.socksAddr); err != nil {
		return relayConfig{}, err
	}
	// A staged rotation pins two certificates under one name (d133). It is a
	// legal state, not a degraded one, so it is said once at boot: an operator
	// reading a peer that refused the certificate it presented has to know a
	// second pin is live until the old row is dropped (d268).
	for _, name := range stagedRotationNames(store.Exits) {
		logLine(sevWarn, "[vpn-relay] %s is in staged rotation: every pinned certificate for that peer is accepted until the old row is dropped (docs/d133)", name)
	}
	return cfg, nil
}

// exitSelfChain is the launcher's documented status for a self-chained relay
// (docs/d095); the binary keeps it so callers/scripts do not need a new code.
const exitSelfChain = 94

// errSelfChained is the sentinel main maps to exitSelfChain. The relay's own
// upstream chain is read from the ambient env, so a value naming this
// process's listener is always a loop, never a legitimate upstream.
var errSelfChained = errors.New("the ambient proxy env already points at the relay's own listener — refusing to start a self-chained relay")

func refuseSelfChain(proxyAddr, socksAddr string) error {
	listeners := []string{proxyAddr, socksAddr}
	for _, name := range chainEnvVars {
		value := os.Getenv(name)
		if value == "" {
			continue
		}
		// Compare as ADDRESSES, not as text: `http://localhost:3128`,
		// `http://127.0.0.1:3128`, `http://[::1]:3128` and the scheme-less
		// spellings all name a listener we are about to bind, while a
		// substring test sees none of them collide with `127.0.0.1:3128`.
		// A missed collision is a self-chained relay: a proxy loop that spins
		// the tunnel dial against itself (docs/d095).
		for _, listener := range listeners {
			if proxyValueNamesListener(name, value, listener) {
				// Never echo value: a proxy URL may carry credentials.
				return fmt.Errorf("%w (%s names this listener; http=%q, socks=%q)", errSelfChained, name, proxyAddr, socksAddr)
			}
		}
	}
	return nil
}

// proxyValueNamesListener reports whether one chain env value addresses the
// given listener. The value goes through parseChainProxy — the same parser the
// dialer uses — so the check cannot disagree with what would actually be
// dialed, including the scheme-less spellings each variable family defaults.
func proxyValueNamesListener(envName, value, listener string) bool {
	chain, err := parseChainProxy(normalizeProxyValue(envName, value))
	if err != nil {
		// An unparseable value is not a chain at all; the dialer refuses it
		// later with a message that names the real problem.
		return false
	}
	wantHost, wantPort, err := net.SplitHostPort(listener)
	if err != nil {
		return false
	}
	gotHost, gotPort, err := net.SplitHostPort(chain.addr)
	if err != nil {
		return false
	}
	// Ports and destinations must both match. IPv4 and IPv6 loopback are
	// deliberately NOT collapsed into one another: a listener bound to
	// 127.0.0.1:3128 and a chain to [::1]:3128 are different sockets, so
	// treating them as a self-chain would refuse a legitimate configuration.
	// Only the `localhost` alias is collapsed, because the resolver is what
	// makes it ambiguous — see loopbackAddr.
	return gotPort == wantPort && sameDestination(gotHost, wantHost)
}

// normalizeProxyValue applies the defaults relayChainFromEnv applies, so the
// self-chain check sees the value the dialer would see: SOCKS_* values are a
// bare host:port (libproxy/GNOME convention) and everything else follows
// curl's scheme-less-means-http rule.
func normalizeProxyValue(envName, value string) string {
	if strings.Contains(value, "://") {
		return value
	}
	// The variable's own convention picks the scheme, exactly as
	// relayChainFromEnv does: SOCKS_SERVER is a bare host:port (libproxy/
	// GNOME), everything else follows curl's scheme-less-means-http rule.
	// Without this the socks port default (1080) would never be applied and a
	// bare `localhost:1080` would read as an http:// chain on port 1080.
	if strings.HasPrefix(strings.ToUpper(envName), "SOCKS_SERVER") {
		return "socks5://" + value
	}
	return "http://" + value
}

// sameDestination compares two host spellings a listener could be reached
// under. Only the `localhost` alias is collapsed onto an address; two literal
// loopback addresses are compared as themselves.
func sameDestination(a, b string) bool {
	if a == b {
		return true
	}
	aAddr, aErr := loopbackHost(a)
	bAddr, bErr := loopbackHost(b)
	if aErr == nil && bErr == nil {
		return aAddr == bAddr
	}
	// DNS names are case-insensitive.
	return strings.EqualFold(a, b)
}

// loopbackHost resolves the one host spelling that is an alias rather than an
// address. `localhost` maps to IPv4 loopback explicitly instead of consulting
// the resolver: estige must not let a hosts-file or resolver rewrite decide
// whether its own listener is self-chained, and 127.0.0.1 is what a
// `localhost` listener binds in the configuration this guards.
func loopbackHost(host string) (netip.Addr, error) {
	if strings.EqualFold(host, "localhost") {
		return netip.MustParseAddr("127.0.0.1"), nil
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return netip.Addr{}, err
	}
	return addr.Unmap(), nil
}

// validate enforces the pre-bind invariants. Callers must treat an error as
// fatal: binding the listeners without a working credential would expose a
// proxy surface whose every request fails anyway (VPN-R26 fail-closed).
func (c *relayConfig) validate() error {
	if c.tunnelURL == nil {
		return errors.New("no tunnel endpoint configured (relay.json)")
	}
	for what, addr := range map[string]string{"http proxy": c.proxyAddr, schemeSOCKS5: c.socksAddr} {
		if err := requireLoopback(addr); err != nil {
			return fmt.Errorf("%s listener: %w", what, err)
		}
	}
	if c.label == "" {
		host, err := os.Hostname()
		if err != nil || host == "" {
			host = "relay"
		}
		c.label = host
	}
	// The label rides the HELLO and lands in this node's and the exit's log
	// records, so its shape is checked where every other wire string is
	// (tunnelproto.go) rather than only for length here.
	if !validTunnelLabel(c.label) {
		return fmt.Errorf("client label must be 0..%d printable ASCII characters (%s)", tunnelLabelMax, envClientLabel)
	}
	return nil
}

// requireLoopback is VPN-R23 made structural: no flag or env value can put
// these listeners anywhere but loopback.
func requireLoopback(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("listen address %q must be host:port: %w", addr, err)
	}
	if host == localhostName {
		return nil
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.IsLoopback() {
		return fmt.Errorf("listen address %q is not loopback (VPN-R23)", addr)
	}
	return nil
}

// relayNode owns the listeners and the health surface (VPN-R27).
type relayNode struct {
	cfg     relayConfig
	live    liveRegistry // in-flight tunnels (docs/d106: state, not a lifetime total)
	lastErr atomic.Value // string: last tunnel failure, for /healthz
	// budget bounds what this node sends at its exit (d270). It lives on the
	// node, not the package, because one relay process serves one exit: a
	// second node in one process would be a second door and deserves its own.
	budget *dialBudget
	// h2Posture is what the exit's edge port has taught this process about
	// h2-post-unbounded (docs/d222): unknown until the first dial, then
	// unbounded or windowed. It is the relay's whole per-edge configuration —
	// the exit's port role is the fact, and one refusal is the discovery.
	h2Posture atomic.Int32
	// alpn* is the edge's ALPN answer and how long it stays trusted (d270
	// negotiatedALPN). The zero value is "never probed", which is exactly what
	// a fresh node should be.
	alpnMu        sync.Mutex
	alpnProto     string
	alpnGoodUntil time.Time
}

// newRelayNode is the one construction path (d072's drift lesson): the live
// registry and the dial budget are set here, so a fixture cannot build a relay
// that runs without the limits production runs with.
func newRelayNode(cfg relayConfig) *relayNode {
	return &relayNode{cfg: cfg, live: newLiveRegistry(), budget: newDialBudget()}
}

// Provisional until a node measures its own edge (d073's spike-before-a-
// constant rule): the
// exit is the one peer every relay shares, so a local burst must not become its
// connection storm (d136 named the shape for the carrier ladder).
const (
	relayDialInterval = 15 * time.Millisecond
	relayDialInFlight = 6
)

// alpnMemory is how long one ALPN probe's answer is trusted before the edge is
// asked again (d270): long enough that the probe stops being per-tunnel, short
// enough that an edge change costs five minutes of extra handshakes, not a
// restart.
const alpnMemory = 5 * time.Minute

// dialBudget is what one relay may spend at its exit (d270): a pace of one
// connection per relayDialInterval and relayDialInFlight live tunnel sessions.
//
// WHY the live session holds the slot instead of the dial: the exit sees
// connections, not intent — an agent fanning out twenty tunnels holds twenty
// TCP+TLS legs on the exit for as long as its streams run, and capping only the
// setup would let the count climb immediately after the cap released. The cost
// is deliberate: the seventh concurrent tunnel WAITS for one to close rather
// than opening early.
type dialBudget struct {
	mu   sync.Mutex
	next time.Time     // earliest instant the next TCP connection may leave
	live chan struct{} // one slot per live tunnel session
}

func newDialBudget() *dialBudget {
	return &dialBudget{live: make(chan struct{}, relayDialInFlight)}
}

// dial wraps a dialFunc so every TCP connection this budget pays for waits its
// turn. The wrapper sits here, not in each carrier, because tunnelDial is the
// one leg every carrier (and the ALPN probe, and the chain hop) rides.
func (b *dialBudget) dial(inner dialFunc) dialFunc {
	return func(dialCtx context.Context, network, addr string) (net.Conn, error) {
		if err := b.pace(dialCtx); err != nil {
			return nil, fmt.Errorf("dial budget: %w", err)
		}
		return inner(dialCtx, network, addr)
	}
}

// pace reserves this connection's instant under the mutex and sleeps until it.
// Reserving before sleeping keeps the queue in arrival order: two dialers that
// both reserved cannot leave at once merely because they woke together.
func (b *dialBudget) pace(ctx context.Context) error {
	now := time.Now()
	b.mu.Lock()
	at := b.next
	if at.Before(now) {
		at = now
	}
	b.next = at.Add(relayDialInterval)
	b.mu.Unlock()
	d := time.Until(at)
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// acquire takes a live-session slot, or gives up when the caller's context
// does: a client that walked away must not keep a place in the queue.
func (b *dialBudget) acquire(ctx context.Context) error {
	select {
	case b.live <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (b *dialBudget) release() { <-b.live }

// budgetedStream hands the session slot back when the tunnel closes. Close is
// the one event every path agrees on — relay()'s stop(), the forward branch's
// deferred Close, and openTunnel's own failure cleanup — so the slot cannot
// outlive the connection it was taken for.
type budgetedStream struct {
	tunnelStream
	once    sync.Once
	release func()
}

func (s *budgetedStream) Close() error {
	s.once.Do(s.release)
	return s.tunnelStream.Close()
}

// sendAbortNow forwards the terminal frame to the session layer: relaying it by
// writeTunnelMsg would join the replay ring, and an abort has to leave now.
func (s *budgetedStream) sendAbortNow(msg []byte) {
	if a, ok := s.tunnelStream.(abortSender); ok {
		a.sendAbortNow(msg)
		return
	}
	_ = s.writeTunnelMsg(msg)
}

// tunnelDial is the one TCP leg every carrier's dial rides (docs/d094):
// direct in the ordinary deployment, through the chain proxy when one is
// configured — one route, one spelling, no per-transport discretion. Every
// connection pays the node's budget here, so no carrier can dial around it
// (d270).
func (c *relayNode) tunnelDial() dialFunc {
	if c.cfg.chain != nil {
		return c.budget.dial(c.cfg.chain.dial)
	}
	return c.budget.dial(directDial)
}

func (c *relayNode) noteError(err error) {
	msg := err.Error()
	if len(msg) > 200 {
		msg = msg[:200]
	}
	c.lastErr.Store(msg)
}

// runRelayNode binds the loopback listeners and serves until runCtx is done.
func runRelayNode(runCtx context.Context, cfg relayConfig) error {
	if err := cfg.validate(); err != nil {
		return err
	}
	var lc net.ListenConfig
	// An injected listener (cfg.proxyListen, the one test seam) skips the
	// bind; production always takes the bind below.
	proxyLn := cfg.proxyListen
	if proxyLn == nil {
		var bindErr error
		proxyLn, bindErr = lc.Listen(runCtx, "tcp", cfg.proxyAddr)
		if bindErr != nil {
			return fmt.Errorf("http proxy listen: %w", bindErr)
		}
	}
	socksLn := cfg.socksListen
	if socksLn == nil {
		var err error
		socksLn, err = lc.Listen(runCtx, "tcp", cfg.socksAddr)
		if err != nil {
			_ = proxyLn.Close()
			return fmt.Errorf("socks5 listen: %w", err)
		}
	}
	c := newRelayNode(cfg)
	// The log shows WHICH tunnel endpoint (host only): the path embeds the
	// capability prefix, which must not land in any log (VPN-R44).
	// The log shows WHICH carriers are on offer (d077 §4): the ladder is
	// constant (docs/d093), so this line states a fact, not a config. The
	// exit's edge port decides the h2 half at the first dial (docs/d222).
	logLine(sevInfo, "[vpn-relay] listeners http=%s socks5=%s tunnel=%s://%s carriers=%s",
		proxyLn.Addr(), socksLn.Addr(), cfg.tunnelURL.Scheme, cfg.tunnelURL.Host, carrierOffer)
	if cfg.chain != nil {
		// Host only — userinfo in a proxy URL is a credential (VPN-R44's
		// law applied to the chain, docs/d094).
		logLine(sevInfo, "[vpn-relay] chain proxy kind=%s host=%s (docs/d094)", cfg.chain.kind, cfg.chain.host())
	}
	if cfg.insecureExit {
		// docs/d171: one warning naming the posture and pointing at the
		// exposure table; the per-generation cost is d171's, not restated.
		logLine(sevWarn, "[vpn-relay] DEGRADED: -insecure-exit is set — certificate verification is skipped and a cleartext ws:// tunnel is accepted; the identity proof and certificate are exposed to whoever terminates the leg (docs/d171)")
	}

	forwardLns, err := c.bindForwards(runCtx, cfg.forwards)
	if err != nil {
		_ = proxyLn.Close()
		_ = socksLn.Close()
		return err
	}
	httpSrv := &http.Server{
		Handler:           instrumentHandler("estige-relay", c),
		ReadHeaderTimeout: 30 * time.Second,
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- httpSrv.Serve(proxyLn) }()
	go c.serveSOCKS(runCtx, socksLn)
	for i, spec := range cfg.forwards {
		go c.serveForward(runCtx, forwardLns[i], spec)
	}
	// Both stop arms must leave the auxiliary listeners unbound: a port that
	// survives the relay reads as "address already in use" to the next start
	// of an in-process caller, hiding whichever bind actually refused.
	closeAuxListeners := func() {
		_ = socksLn.Close()
		for _, ln := range forwardLns {
			_ = ln.Close()
		}
	}

	select {
	case <-runCtx.Done():
		// Drain rather than kill (docs/d171's rotation primitive): a
		// restart is how a credential rotates, and truncating every live
		// response to rotate one is a choice, not a requirement.
		logLine(sevInfo, "[vpn-relay] signal received; draining %d live tunnel(s) (grace %s)", c.live.count(), drainGrace)
		shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(runCtx), drainGrace)
		defer cancel()
		closeAuxListeners()
		go func() {
			if err := httpSrv.Shutdown(shutdownCtx); err != nil {
				logLine(sevWarn, "[vpn-relay] drain: %v", err)
			}
		}()
		// Hijacked CONNECT sessions are not net/http handlers; the registry
		// is the real wait (docs/d106).
		drainLive(&c.live, drainGrace)
		<-time.After(200 * time.Millisecond)
		return nil
	case err := <-serveErr:
		// The HTTP listener died on its own, so nothing else will close the
		// listeners bound above — the shared close is the one place that
		// keeps every -L port and the socks port from outliving the relay.
		closeAuxListeners()
		if errors.Is(err, http.ErrServerClosed) || strings.Contains(err.Error(), "use of closed network connection") {
			return nil
		}
		return err
	}
}

// ---------------------------------------------------------------------------
// Tunnel establishment (VPN-R11/R12/R16)
// ---------------------------------------------------------------------------

// tunnelErrReason is the refusal token the records carry: the exit's
// CONNECT_ERR vocabulary when the peer refused, and the local dial class
// otherwise, so the log line and the app's problem body agree (docs/d106).
func tunnelErrReason(err error) string {
	if rej, ok := errors.AsType[*connectRejectedError](err); ok {
		return rej.reason
	}
	return errReasonDial
}

// refusedRecord is one admission failure at the relay, in d106's vocabulary.
func (c *relayNode) refusedRecord(target, via, url, reason string) {
	sessionRecord{
		Role: roleRelay, Event: eventRefused, Label: c.cfg.label,
		Via: via, Target: target, URL: url, Reason: reason,
	}.emit()
}

// beginRelaySession registers an admitted tunnel for the open/close records
// and the status surface. The finish func emits the close from the live
// counters, so both the pump and the cleartext exchange report the same way.
func (c *relayNode) beginRelaySession(s tunnelStream, target, via, url string) (*liveSession, func(relayStats)) {
	start := time.Now()
	live := &liveSession{
		id: s.sessionID(), label: c.cfg.label, via: via, target: target,
		transport: s.transport(), start: start, stream: s,
	}
	c.live.register(live)
	identity := sessionRecord{
		Role: roleRelay, ID: live.id, Label: live.label, Via: via,
		Transport: live.transport, Target: target, URL: url,
	}
	open := identity
	open.Event = eventOpen
	open.emit()
	return live, func(stats relayStats) {
		c.live.unregister(live)
		closeRec := identity
		closeRec.Event = eventClose
		closeRec.Outcome = stats.outcome
		closeRec.Abort = stats.abort
		closeRec.Up = live.up.Load()
		closeRec.Down = live.down.Load()
		closeRec.Duration = time.Since(start).Milliseconds()
		closeRec.emit()
	}
}

// connectRejectedError carries the exit node's CONNECT_ERR reason so each
// local surface can map policy refusals to its own vocabulary.
type connectRejectedError struct{ reason string }

func (e *connectRejectedError) Error() string {
	return "tunnel refused CONNECT: " + e.reason
}

// deniedReason groups the policy verdicts: all of them mean "the operator's
// egress rules said no", which is 403 on HTTP and "not allowed by ruleset"
// on SOCKS — a transport failure is not that.
func deniedReason(reason string) bool {
	switch reason {
	case errReasonDenied, errReasonPortDenied, errReasonTargetIP, errReasonBogon:
		return true
	}
	return false
}

// openTunnel dials the tunnel leg, authenticates on the handshake
// (VPN-R12), completes HELLO/HELLO_OK, and issues CONNECT for target.
// Success returns a live, unmuxed tunnel (VPN-R17: one wss per CONNECT in
// v2 — no session reuse yet, so every local connection pays one handshake;
// the v3 mux is what removes that).
// carrierOffer is the full ladder in rank order (docs/d077 §4), spelled
// with carrier names (d105) rather than letters. It is deliberately a
// constant: selection is the relay node's per-dial ranking of what the
// endpoint actually offers, and an operator override could only ever degrade
// the ladder — the -modes/MODES knob retired with docs/d093.
const carrierOffer = "h2-post-unbounded, websocket, h2-post-windowed"

// dialTransport chooses the session's carrier from what the endpoint
// actually supports (docs/d077 §4, "negotiation, not path"): the ladder is
// constant (docs/d093) — ALPN decides h2 versus http/1.1, the upgrade probe
// separates the WebSocket from the h1.1 windows, and a carrier that fails
// routes around to the next built one as if it were censorship. The fallback
// never retries in a way that would reveal intent, and with nothing left it
// fails closed (VPN-R26).
//
// The h2 half is learned, not configured (docs/d222): the relay offers
// h2-post-unbounded first, and an exit port serving a capped edge refuses it
// at request initiation. One refusal switches this process to the order
// websocket → h2-post-windowed, and the posture is remembered so later
// CONNECTs pay nothing. An uncapped edge never refuses, so it keeps the
// lowest-overhead carrier first. h1.1-post-windowed retired with d241: no
// rung below h2-post-windowed exists, so an endpoint that refuses all three
// fails closed.
//
// A refused exit proof is NOT a carrier failure (d131): it means the peer
// could not authenticate itself, so the dial stops there — demoting would
// hand the session to whatever refused it.
func (c *relayNode) dialTransport(dialCtx context.Context, id string) (tunnelStream, error) {
	return c.walkLadder(dialCtx, id, false)
}

// resumeTransport opens a carrier for a session that already exists (d271).
// It walks the same ladder without the windowed rung: a window's life ends with
// its own proof (d236), so that carrier has nothing to re-attach to.
func (c *relayNode) resumeTransport(dialCtx context.Context, id string) (tunnelStream, error) {
	return c.walkLadder(dialCtx, id, true)
}

func (c *relayNode) walkLadder(dialCtx context.Context, id string, resume bool) (tunnelStream, error) {
	var attempts []string
	record := func(carrier string, err error) {
		attempts = append(attempts, fmt.Sprintf("%s: %v", carrier, err))
	}
	credentialRefused := func(err error) bool { return errors.Is(err, errAdmission) }
	posture := c.h2Posture.Load()
	if posture != h2PostureWindowed {
		s, err := c.openH2Carrier(dialCtx, id, false, resume)
		if err == nil {
			c.h2Posture.Store(h2PostureUnbounded)
			logLine(sevInfo, "[vpn-relay] tunnel carrier=%s", s.transport())
			return s, nil
		}
		if credentialRefused(err) {
			return nil, err
		}
		record(carrierH2Unbounded, err)
		if errors.Is(err, errUnboundedRefused) {
			c.h2Posture.Store(h2PostureWindowed)
			logLine(sevInfo, "[vpn-relay] the exit refused h2-post-unbounded at request initiation; this edge port uses the windowed carriers")
		} else {
			logLine(sevWarn, "[vpn-relay] h2-post-unbounded failed (%v); trying websocket", err)
		}
	}
	ws, err := c.openWebSocket(dialCtx, id, resume)
	if err == nil {
		logLine(sevInfo, "[vpn-relay] tunnel carrier=%s", ws.transport())
		return ws, nil
	}
	if credentialRefused(err) {
		return nil, err
	}
	record(carrierWebSocket, err)
	if resume {
		return nil, fmt.Errorf("no resumable carrier survived: %s", strings.Join(attempts, "; "))
	}
	logLine(sevWarn, "[vpn-relay] websocket failed (%v); trying h2-post-windowed", err)

	s, err := c.openH2Carrier(dialCtx, id, true, false)
	if err == nil {
		logLine(sevInfo, "[vpn-relay] tunnel carrier=%s", s.transport())
		return s, nil
	}
	if credentialRefused(err) {
		return nil, err
	}
	record(carrierH2Windowed, err)
	logLine(sevWarn, "[vpn-relay] h2-post-windowed failed (%v); no rung left", err)

	if len(attempts) == 1 {
		return nil, errors.New(attempts[0])
	}
	return nil, fmt.Errorf("no offered carrier survived (fail-closed VPN-R26): %s",
		strings.Join(attempts, "; "))
}

// openH2Carrier asks what ALPN the edge offers and opens one of the h2 POST
// carriers. The answer is remembered (negotiatedALPN), so the probe's whole
// throwaway handshake is paid once per alpnMemory rather than once per tunnel.
func (c *relayNode) openH2Carrier(dialCtx context.Context, id string, windowed, resume bool) (tunnelStream, error) {
	proto, err := c.negotiatedALPN(dialCtx)
	if err != nil {
		return nil, fmt.Errorf("ALPN probe: %w", err)
	}
	if proto != "h2" {
		return nil, fmt.Errorf("h2 not offered (ALPN %q)", proto)
	}
	if windowed {
		return c.openH2Windowed(dialCtx, id, c.cfg.insecureExit)
	}
	return c.openH2Unbounded(dialCtx, id, c.cfg.insecureExit, resume)
}

// negotiatedALPN is the edge's ALPN answer, probed at most once per
// alpnMemory (d270). WHY the memory exists: alpnNegotiate opens a TLS
// connection, reads the negotiated protocol and closes it, so probing per
// tunnel made the h2 path pay two connections for every session — the probe
// was half the fan-out the dial budget is there to bound. WHY it expires: the
// answer is the edge's, not ours, and a five-minute staleness means an edge
// change is rediscovered without a restart, which a process-lifetime cache
// would not do. Only a successful probe is remembered; an error is retried on
// the next dial.
func (c *relayNode) negotiatedALPN(dialCtx context.Context) (string, error) {
	now := time.Now()
	c.alpnMu.Lock()
	proto, trusted := c.alpnProto, now.Before(c.alpnGoodUntil)
	c.alpnMu.Unlock()
	if trusted {
		return proto, nil
	}
	proto, err := alpnNegotiate(dialCtx, c.cfg.tunnelURL, []string{"h2", protoHTTP11}, c.tunnelDial(), c.cfg.insecureExit)
	if err != nil {
		return "", err
	}
	c.alpnMu.Lock()
	c.alpnProto, c.alpnGoodUntil = proto, now.Add(alpnMemory)
	c.alpnMu.Unlock()
	return proto, nil
}

// openWebSocket is the WebSocket rung, extracted so every ladder shares one
// handshake spelling.
func (c *relayNode) openWebSocket(dialCtx context.Context, id string, resume bool) (tunnelStream, error) {
	hdr, nonce, err := c.cfg.channelHeaders()
	if err != nil {
		return nil, err
	}
	hdr.Set(sessionIDHeader, id)
	if resume {
		hdr.Set(resumeHeader, id)
	}
	ws, err := wsDial(dialCtx, c.cfg.tunnelURL, hdr, c.tunnelDial(), c.cfg.insecureExit)
	if err != nil {
		return nil, err
	}
	if err := c.cfg.verifyExitResponse(ws.respHeader, nonce); err != nil {
		_ = ws.Close()
		return nil, err
	}
	return ws, nil
}

func (c *relayNode) openTunnel(dialCtx context.Context, target string) (tunnelStream, error) {
	// d270's ceiling: a request that needs a seventh live tunnel waits HERE,
	// before any connection leaves the host, and gives up only when its own
	// context does. The slot is taken before the ladder so its retries, its
	// ALPN probe and its carrier dial all belong to the one session that
	// holds it.
	if err := c.budget.acquire(dialCtx); err != nil {
		// Any other failure in this function reaches /healthz through
		// noteError; a wait that gave up must too, or the only surface that
		// reports tunnel failures stays silent about saturation.
		c.noteError(err)
		return nil, fmt.Errorf("tunnel dial budget: %w", err)
	}
	taken := true
	defer func() {
		if taken {
			c.budget.release()
		}
	}()

	// One id per app connection: the demotion ladder's attempts and the
	// carrier that finally wins share it (docs/d106).
	id, err := newSessionID()
	if err != nil {
		return nil, err
	}
	s, err := c.dialTransport(dialCtx, id)
	if err != nil {
		err = fmt.Errorf("tunnel dial: %w", err)
		c.noteError(err)
		return nil, err
	}
	ok := false
	defer func() {
		if !ok && s != nil {
			_ = s.Close()
		}
	}()

	// The carrier's name is read before the reassignment: innerChannel
	// returns a nil stream on failure (docs/d188), so that branch must not
	// touch s — a nil-interface call panics here, a second one inside the
	// deferred close is process-fatal, and the handshake has already closed
	// the carrier the warn names.
	transport := s.transport()
	s, err = c.innerChannel(dialCtx, s)
	if err != nil {
		logLine(sevWarn, "[vpn-relay] inner handshake failed on %s: %v", transport, err)
		c.noteError(err)
		return nil, err
	}
	if err := c.helloExit(s); err != nil {
		c.noteError(err)
		return nil, err
	}

	if err := sendFrame(s, frameConnect, []byte(target)); err != nil {
		c.noteError(err)
		return nil, err
	}
	msg, err := readTunnelFrame(s)
	if err != nil {
		c.noteError(err)
		return nil, fmt.Errorf("tunnel CONNECT: %w", err)
	}
	typ, _, payload, err := decodeFrame(msg)
	if err != nil {
		c.noteError(err)
		return nil, err
	}
	switch typ {
	case frameConnected:
	case frameConnectErr:
		rej := &connectRejectedError{reason: string(payload)}
		c.noteError(rej)
		return nil, rej
	default:
		err = fmt.Errorf("%w: unexpected frame %d after CONNECT", errProtocol, typ)
		c.noteError(err)
		return nil, err
	}

	// The session outlives its carrier from here (d271): relay() pumps the
	// wrapper, so a lost carrier costs a pause instead of the application's
	// connection. The re-dial rides the same budget the first dial paid — the
	// session never released its slot, so a retry takes no second one.
	sessionCtx, cancelSession := context.WithCancel(context.WithoutCancel(dialCtx))
	session := newResumeStreamRelay(id, s, cancelSession, func(recv uint64) (tunnelStream, uint64, error) {
		return c.resumeDial(sessionCtx, id, recv)
	})

	// The relay owns the deadlines from here (VPN-R14).
	_ = s.setReadDeadline(time.Time{})
	ok = true
	taken = false
	return &budgetedStream{tunnelStream: session, release: c.budget.release}, nil
}

// innerChannel puts the session's own TLS above a carrier that carries a raw
// stream (d188). The two windowed POST carriers have their own per-window
// TLS, so they arrive already wrapped and pass through.
func (c *relayNode) innerChannel(dialCtx context.Context, s tunnelStream) (tunnelStream, error) {
	if s.transport() != carrierH2Unbounded && s.transport() != carrierWebSocket {
		return s, nil
	}
	local := tls.Certificate{Certificate: [][]byte{c.cfg.selfDER}, PrivateKey: c.cfg.store.Private}
	conn, err := clientChannelHandshake(dialCtx, s, local, c.cfg.peerCerts)
	if err != nil {
		return nil, err
	}
	return newTLSTunnelStream(conn, s), nil
}

// helloExit speaks the opening exchange both preambles start with: HELLO, then
// the version the exit answers with. The version check is the whole reason a
// v1 peer is refused rather than handed a frame it cannot name.
func (c *relayNode) helloExit(s tunnelStream) error {
	_ = s.setReadDeadline(time.Now().Add(tunnelHandshakeTimeout))
	hello, err := encodeHello(c.cfg.label)
	if err != nil {
		return err
	}
	if err := sendFrame(s, frameHello, hello); err != nil {
		return err
	}
	msg, err := readTunnelFrame(s)
	if err != nil {
		return fmt.Errorf("tunnel HELLO: %w", err)
	}
	typ, _, payload, err := decodeFrame(msg)
	if err != nil || typ != frameHelloOK || len(payload) != 1 || payload[0] != tunnelVersion {
		return fmt.Errorf("%w: unexpected HELLO_OK", errProtocol)
	}
	return nil
}

// resumeDial re-binds an existing session to a new carrier (d271): the same
// ladder, the same admission proof, a fresh inner handshake, then RESUME
// instead of CONNECT. recv is how much of the exit's direction this side holds,
// so the exit knows where to resume its own replay.
func (c *relayNode) resumeDial(dialCtx context.Context, id string, recv uint64) (tunnelStream, uint64, error) {
	s, err := c.resumeTransport(dialCtx, id)
	if err != nil {
		return nil, 0, fmt.Errorf("resume carrier: %w", err)
	}
	ok := false
	defer func() {
		if !ok && s != nil {
			_ = s.Close()
		}
	}()

	// Same nil-guard as openTunnel: innerChannel hands back a nil stream on
	// handshake failure (already closed by the handshake), and this deferred
	// close runs in resume.go's detached reconnect goroutine, where a
	// panic is process-fatal.
	s, err = c.innerChannel(dialCtx, s)
	if err != nil {
		return nil, 0, err
	}
	if err := c.helloExit(s); err != nil {
		return nil, 0, err
	}
	if err := sendFrame(s, frameResume, encodeOffset(recv)); err != nil {
		return nil, 0, err
	}
	msg, err := readTunnelFrame(s)
	if err != nil {
		return nil, 0, fmt.Errorf("tunnel RESUME: %w", err)
	}
	typ, _, payload, err := decodeFrame(msg)
	if err != nil {
		return nil, 0, err
	}
	switch typ {
	case frameResumeOK:
		peerOff, err := decodeOffset(payload)
		if err != nil {
			return nil, 0, err
		}
		_ = s.setReadDeadline(time.Time{})
		ok = true
		return s, peerOff, nil
	case frameResumeErr:
		return nil, 0, fmt.Errorf("%w: %s", errResumeRefused, resumeErrName(payload))
	default:
		return nil, 0, fmt.Errorf("%w: unexpected frame %d after RESUME", errProtocol, typ)
	}
}

// ---------------------------------------------------------------------------
// HTTP CONNECT listener (VPN-R24)
// ---------------------------------------------------------------------------

// ServeHTTP multiplexes the loopback surface: CONNECT tunnels (the byte
// pump), d103's cleartext forward branch, and health — the 405 for
// everything else stays deliberate (no camouflage contract on loopback).
// https/wss absolute-form requests fall through to it on purpose: those
// still ride CONNECT as opaque bytes (VPN-R25), and no branch consults a
// host set — mode-A-only by decision (docs/d080 as narrowed by d103).
func (c *relayNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Single-use wrapper posture (d304): every local door, including /healthz,
	// answers the same camouflage 404 without this evaluation's credential.
	// No 407 or 403 oracle distinguishes the relay from an unused port.
	if c.cfg.credential != nil && !c.cfg.credential.basicOK(r.Header.Get("Proxy-Authorization")) {
		writeFunnel404(w, r)
		return
	}
	switch {
	case r.Method == http.MethodConnect:
		c.handleConnect(w, r)
	case r.URL.IsAbs() && (r.URL.Scheme == schemeHTTP || r.URL.Scheme == schemeWS):
		c.handleForward(w, r)
	// Health is this surface's own origin-form endpoint; an absolute-form
	// request is an address, not a question about the relay (d103).
	case r.Method == http.MethodGet && !r.URL.IsAbs() && r.URL.Path == healthPath:
		c.handleHealth(w, r)
	default:
		w.Header().Set("Allow", "CONNECT, GET /healthz")
		writeProblem(w, r, http.StatusMethodNotAllowed, "method-not-allowed",
			"This loopback port accepts only CONNECT tunnels and "+healthPath, errors.New("method not allowed"))
	}
}

// handleHealth is VPN-R27: a local, non-secret status surface — tunnel
// endpoint (host only), session count, last failure. Never the credential.
func (c *relayNode) handleHealth(w http.ResponseWriter, _ *http.Request) {
	last, _ := c.lastErr.Load().(string)
	status := map[string]any{
		"status":    "ok",
		"tunnel":    c.cfg.tunnelURL.Scheme + "://" + c.cfg.tunnelURL.Host,
		"sessions":  c.live.count(),
		"in_flight": c.live.snapshot(),
		"degraded":  c.cfg.insecureExit,
	}
	if c.cfg.chain != nil {
		status["chain"] = c.cfg.chain.kind + "://" + c.cfg.chain.host()
	}
	if last != "" {
		status["last_error"] = last
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if encErr := json.NewEncoder(w).Encode(status); encErr != nil {
		logLine(sevWarn, "[vpn-relay] health response encode: %v", encErr)
	}
}

// localTargetRefusal is the relay's own target gate (d163/d242): what it
// refuses itself, before a tunnel exists, and the SOCKS reply byte that
// refusal is worth. ("", 0) means the target may be handed to the tunnel,
// where the exit's policy answers the rest. The codes keep their meanings:
// 0x02 is a refusal no switch re-enables — the guarantee answers first here
// exactly as it does at the exit — and 0x08 is the address form's refusal
// under -refuse-ip-targets, the opt-in strict door.
func (c *relayNode) localTargetRefusal(host string) (detail string, socksRep byte) {
	if isBogonName(host) {
		return "target " + host + " is a guaranteed-refused name (localhost and .localhost, d163)", 0x02
	}
	if addr, ok := parseIPLiteral(host); ok {
		if isGuaranteedBogon(addr) {
			return "target " + addr.String() + " is a guaranteed-bogon address (d163)", 0x02
		}
		if c.cfg.refuseIPTargets {
			return "this relay refuses address targets by configuration (-refuse-ip-targets, d242)", 0x08
		}
	}
	return "", 0
}

func (c *relayNode) handleConnect(w http.ResponseWriter, r *http.Request) {
	target := connectTarget(r)
	host, _, err := splitConnectTarget(target)
	if err != nil {
		// No port means no protocol target (VPN-R21's ports are explicit);
		// this is the application's mistake, not a tunnel failure.
		c.refusedRecord(target, viaConnect, "", errReasonInvalid)
		writeProblem(w, r, http.StatusBadRequest, "bad-connect-target",
			"CONNECT target must be host:port", err)
		return
	}
	// The relay's own gate (d163) runs before a tunnel exists: a target
	// this relay must not relay dies here, in the local problem vocabulary,
	// and no session opens on the exit for it.
	if detail, _ := c.localTargetRefusal(host); detail != "" {
		c.refusedRecord(target, viaConnect, "connect://"+target, errReasonBogon)
		writeProblem(w, r, http.StatusForbidden, "target-refused",
			"This relay refuses that target", errors.New(detail))
		return
	}
	ws, err := c.openTunnel(r.Context(), target)
	if err != nil {
		status, code, title := httpStatusForTunnelErr(err)
		c.refusedRecord(target, viaConnect, "connect://"+target, tunnelErrReason(err))
		writeProblem(w, r, status, code, title, err)
		return
	}

	conn, brw, err := http.NewResponseController(w).Hijack()
	if err != nil {
		_ = ws.Close()
		writeProblem(w, r, http.StatusInternalServerError, "hijack-failed",
			"Could not switch protocols on the local connection", err)
		return
	}
	if _, err := brw.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		_ = conn.Close()
		_ = ws.Close()
		return
	}
	if err := brw.Flush(); err != nil {
		_ = conn.Close()
		_ = ws.Close()
		return
	}
	// docs/d171's guard wraps the blind door while the switch is on: the
	// first client bytes are classified, and an HTTP request line closes the
	// tunnel instead of forwarding a cleartext HTTP service.
	var guard *degradedGuard
	if c.cfg.insecureExit {
		guard = newDegradedGuard(conn, c, target, viaConnect)
		conn = guard
	}
	// An application that pipelined bytes onto the same segment as its
	// CONNECT request already has them in the hijack buffer; they are part
	// of the tunnel stream and must not be dropped before the relay starts
	// reading the raw socket.
	if n := brw.Reader.Buffered(); n > 0 {
		early, _ := brw.Peek(n)
		if guard != nil && guard.checkEarly(early) {
			_ = ws.Close()
			return
		}
		if err := sendFrame(ws, frameData, early); err != nil {
			_ = conn.Close()
			_ = ws.Close()
			return
		}
	}
	live, finish := c.beginRelaySession(ws, target, viaConnect, "connect://"+target)
	stats, _ := relay(ws, conn, live)
	finish(stats)
}

// connectTarget extracts the CONNECT authority (r.Host for HTTP/1.1
// server requests; the URL forms cover quirks of older HTTP clients).
func connectTarget(r *http.Request) string {
	if r.Host != "" {
		return r.Host
	}
	if r.URL.Host != "" {
		return r.URL.Host
	}
	return r.URL.Opaque
}

func httpStatusForTunnelErr(err error) (status int, code, title string) {
	if rej, ok := errors.AsType[*connectRejectedError](err); ok {
		switch {
		case deniedReason(rej.reason):
			return http.StatusForbidden, "tunnel-denied",
				"The tunnel's egress policy refused the target"
		case rej.reason == errReasonInvalid:
			return http.StatusBadRequest, "bad-connect-target",
				"The tunnel could not parse the CONNECT target"
		default:
			return http.StatusBadGateway, "tunnel-dial-failed",
				"The tunnel could not reach the target"
		}
	}
	return http.StatusBadGateway, "tunnel-unavailable",
		"The tunnel could not be established"
}

// ---------------------------------------------------------------------------
// SOCKS5 listener (VPN-R23)
// ---------------------------------------------------------------------------

func (c *relayNode) serveSOCKS(runCtx context.Context, ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			// Shutdown closes the listener under us; anything else (a file
			// descriptor limit is the realistic one) takes the whole SOCKS
			// surface away, which the operator has to hear about.
			if runCtx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			logLine(sevWarn, "[vpn-relay] socks5 accept: %v", err)
			return
		}
		go c.handleSOCKS(runCtx, conn)
	}
}

// handleSOCKS speaks just enough RFC 1928: no-auth in standalone server mode
// (the listener is loopback-only, VPN-R23 — a credential check there would be
// theater), RFC 1929 username/password in single-use wrapper mode (d304),
// then CONNECT with domain or IP address types. Domain names pass through
// unresolved; an address target is dialed like one unless -refuse-ip-targets
// turns the strict door on, and the guaranteed refusals answer first either
// way (localTargetRefusal, d163/d242).
func (c *relayNode) handleSOCKS(connCtx context.Context, conn net.Conn) {
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(socksHandshakeTimeout))

	var head [2]byte
	if _, err := io.ReadFull(conn, head[:]); err != nil {
		return
	}
	if head[0] != socksVersion {
		return
	}
	methods := make([]byte, int(head[1]))
	if _, err := io.ReadFull(conn, methods); err != nil {
		return
	}
	if c.cfg.credential != nil {
		if !containsByte(methods, socksAuthUserPass) {
			_, _ = conn.Write([]byte{socksVersion, 0xff})
			return
		}
		if !c.socksAuth(conn) {
			return
		}
	} else {
		if !containsByte(methods, socksNoAuth) {
			_, _ = conn.Write([]byte{socksVersion, 0xff})
			return
		}
		if _, err := conn.Write([]byte{socksVersion, socksNoAuth}); err != nil {
			return
		}
	}

	var req [4]byte
	if _, err := io.ReadFull(conn, req[:]); err != nil {
		return
	}
	if req[0] != socksVersion {
		return
	}
	if req[1] != 1 { // only CONNECT
		socksReply(conn, 0x07)
		return
	}

	var host string
	switch req[3] {
	case 1: // IPv4 literal
		var b [4]byte
		if _, err := io.ReadFull(conn, b[:]); err != nil {
			return
		}
		host = netip.AddrFrom4(b).String()
	case 4: // IPv6 literal
		var b [16]byte
		if _, err := io.ReadFull(conn, b[:]); err != nil {
			return
		}
		// As spelled, without an unmap: a v4-in-v6 address stays in the
		// mapped block where the guaranteed refusal catches it (d146).
		host = netip.AddrFrom16(b).String()
	case 3: // domain name
		var l [1]byte
		if _, err := io.ReadFull(conn, l[:]); err != nil {
			return
		}
		name := make([]byte, int(l[0]))
		if _, err := io.ReadFull(conn, name); err != nil {
			return
		}
		host = string(name)
	default:
		socksReply(conn, 0x08)
		return
	}
	// One gate for every address form, before the port bytes are read and
	// before a tunnel exists (d163).
	if detail, rep := c.localTargetRefusal(host); detail != "" {
		c.refusedRecord(host, viaSOCKS, "", errReasonBogon)
		socksReply(conn, rep)
		return
	}
	var portBytes [2]byte
	if _, err := io.ReadFull(conn, portBytes[:]); err != nil {
		return
	}
	target := net.JoinHostPort(host, strconv.FormatUint(uint64(binary.BigEndian.Uint16(portBytes[:])), 10))

	ws, err := c.openTunnel(connCtx, target)
	if err != nil {
		c.refusedRecord(target, viaSOCKS, "", tunnelErrReason(err))
		socksReply(conn, socksRepForTunnelErr(err))
		return
	}
	// The budget's queue wait is unbounded and runs inside the one absolute
	// deadline this door armed at entry, so re-arm it: a request that queued
	// past the window would otherwise establish a tunnel and then fail to
	// write its reply — an exit connection paid for and thrown away (d270).
	_ = conn.SetDeadline(time.Now().Add(socksHandshakeTimeout))
	// BND.ADDR/BND.PORT 0.0.0.0:0 — the bound address is meaningless when
	// the real one is behind the tunnel.
	if _, err := conn.Write([]byte{socksVersion, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0}); err != nil {
		_ = ws.Close()
		return
	}
	_ = conn.SetDeadline(time.Time{})
	// docs/d171's guard on the second blind door: same first-bytes
	// classification as CONNECT, and the same narrowness.
	appConn := conn
	if c.cfg.insecureExit {
		appConn = newDegradedGuard(conn, c, target, viaSOCKS)
	}
	live, finish := c.beginRelaySession(ws, target, viaSOCKS, "")
	stats, _ := relay(ws, appConn, live)
	finish(stats)
}

// socksAuth completes RFC 1929 username/password authentication against this
// evaluation's one credential. A mismatch closes after the failure reply:
// SOCKS5 has no 404, and no extra detail about the relay is offered.
func (c *relayNode) socksAuth(conn net.Conn) bool {
	if _, err := conn.Write([]byte{socksVersion, socksAuthUserPass}); err != nil {
		return false
	}
	var ver [1]byte
	if _, err := io.ReadFull(conn, ver[:]); err != nil || ver[0] != 1 {
		return false
	}
	var ulen, plen [1]byte
	if _, err := io.ReadFull(conn, ulen[:]); err != nil {
		return false
	}
	user := make([]byte, ulen[0])
	if _, err := io.ReadFull(conn, user); err != nil {
		return false
	}
	if _, err := io.ReadFull(conn, plen[:]); err != nil {
		return false
	}
	pass := make([]byte, plen[0])
	if _, err := io.ReadFull(conn, pass); err != nil {
		return false
	}
	if !c.cfg.credential.matches(string(user), string(pass)) {
		_, _ = conn.Write([]byte{1, 1})
		return false
	}
	_, err := conn.Write([]byte{1, 0})
	return err == nil
}

func socksReply(conn net.Conn, rep byte) {
	_, _ = conn.Write([]byte{socksVersion, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
}

func socksRepForTunnelErr(err error) byte {
	var rej *connectRejectedError
	switch {
	case errors.As(err, &rej) && deniedReason(rej.reason):
		return 0x02 // connection not allowed by ruleset — policy said no
	case errors.As(err, &rej) && rej.reason == errReasonInvalid:
		return 0x08
	default:
		return 0x01 // tunnel down: refuse (kill switch, VPN-R26)
	}
}

func containsByte(b []byte, want byte) bool {
	return slices.Contains(b, want)
}
