// cli_test.go — the argv surface both roles share: `estige -h` names every verb
// it dispatches, and a verb that mutates the store refuses to act on defaults
// alone (d215 applied to keygen).
package main

import (
	"bytes"
	"errors"
	"flag"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestUsageListsEveryVerb: the help and the dispatch read one table, so a verb
// missing here is one the dispatch still reaches but nobody can discover.
func TestUsageListsEveryVerb(t *testing.T) {
	buf := &bytes.Buffer{}
	previous := flag.CommandLine.Output()
	flag.CommandLine.SetOutput(buf)
	t.Cleanup(func() { flag.CommandLine.SetOutput(previous) })

	printUsage()
	out := buf.String()
	for _, want := range []string{
		"estige keygen -principal NAME",
		"estige public -f",
		"estige key check",
		"estige proxy-env",
		"-mode",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("help omits %q:\n%s", want, out)
		}
	}
}

// TestDispatchVerbIgnoresNonVerbs: an unmatched argv must fall through to the
// node's own flag parsing, which refuses a stray word instead of booting.
func TestDispatchVerbIgnoresNonVerbs(t *testing.T) {
	for _, argv := range [][]string{nil, {"keygenx"}, {"key"}} {
		if dispatchVerb(argv) {
			t.Fatalf("dispatchVerb(%q) claimed a verb", argv)
		}
	}
}

// TestKeygenRefusesBareInvocation: a mint is the store's trust config, so it
// takes a named principal. Re-executed as the tool because the refusal exits
// the process.
func TestKeygenRefusesBareInvocation(t *testing.T) {
	if os.Getenv("ESTIGE_TEST_BARE_KEYGEN") == "1" {
		runKeygen(nil)
		return
	}
	store := t.TempDir()
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=TestKeygenRefusesBareInvocation$")
	cmd.Env = append(os.Environ(), "ESTIGE_TEST_BARE_KEYGEN=1", "XDG_DATA_HOME="+store)
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("bare keygen exited 0: %s", out)
	}
	if !strings.Contains(string(out), "-principal") {
		t.Fatalf("refusal does not name -principal: %s", out)
	}
	if _, statErr := os.Stat(filepath.Join(store, "estige", keygenPrvDirName)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("bare keygen touched the store: %v", statErr)
	}
}
