//go:build unix

package native

import (
	"bytes"
	"context"
	"encoding/base64"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
	"github.com/travisennis/cake-chrome/host/internal/version"
)

func TestFrameRoundTrip(t *testing.T) {
	var buffer bytes.Buffer
	payload := []byte(`{"v":1,"type":"hello"}`)
	if err := WriteFrame(&buffer, payload); err != nil {
		t.Fatal(err)
	}
	decoded, err := ReadFrame(&buffer, protocol.MaxHostMessage)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(decoded, payload) {
		t.Fatalf("got %q, want %q", decoded, payload)
	}
}

func TestFrameRejectsOversize(t *testing.T) {
	var buffer bytes.Buffer
	if err := WriteFrame(&buffer, []byte("too large")); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadFrame(&buffer, 4); err == nil {
		t.Fatal("expected an oversize error")
	}
}

func TestEnsureAcceptsCurrentDaemon(t *testing.T) {
	root, listener := daemonSocket(t)
	defer func() { _ = listener.Close() }()
	t.Setenv("CAKE_CHROME_NO_AUTOSTART", "1")

	state, err := config.NewDaemonState(version.Value)
	if err != nil {
		t.Fatal(err)
	}
	if err := config.WriteDaemonState(root, state); err != nil {
		t.Fatal(err)
	}

	socket, err := Ensure(context.Background(), root)
	if err != nil {
		t.Fatal(err)
	}
	if socket != config.SocketPath(root) {
		t.Fatalf("socket = %q, want %q", socket, config.SocketPath(root))
	}
}

func TestEnsureRejectsStaleDaemonWhenAutostartIsDisabled(t *testing.T) {
	root, listener := daemonSocket(t)
	defer func() { _ = listener.Close() }()
	t.Setenv("CAKE_CHROME_NO_AUTOSTART", "1")

	state, err := config.NewDaemonState("old-build")
	if err != nil {
		t.Fatal(err)
	}
	if err := config.WriteDaemonState(root, state); err != nil {
		t.Fatal(err)
	}

	_, err = Ensure(context.Background(), root)
	if err == nil || !strings.Contains(err.Error(), "different build") {
		t.Fatalf("Ensure error = %v, want a stale-daemon error", err)
	}
}

func daemonSocket(t *testing.T) (string, net.Listener) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "state")
	if err := config.EnsureRoot(root); err != nil {
		t.Fatal(err)
	}
	host := filepath.Join(t.TempDir(), "cake-chrome-host")
	if err := os.WriteFile(host, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CAKE_CHROME_HOST_BIN", host)
	socketFile, err := os.CreateTemp("/tmp", "cake-chrome-test-*.sock")
	if err != nil {
		t.Fatal(err)
	}
	socket := socketFile.Name()
	_ = socketFile.Close()
	_ = os.Remove(socket)
	t.Setenv("CAKE_CHROME_SOCKET", socket)
	t.Cleanup(func() { _ = os.Remove(socket) })
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	return root, listener
}

func TestChunkLineReassembles(t *testing.T) {
	line := []byte(strings.Repeat("a", protocol.ChunkRawBytes+1024))
	chunks, err := ChunkLine(line)
	if err != nil {
		t.Fatal(err)
	}
	if len(chunks) != 2 {
		t.Fatalf("chunks = %d, want 2", len(chunks))
	}
	var rebuilt []byte
	for index, chunk := range chunks {
		if chunk.Index != index || chunk.Count != len(chunks) {
			t.Fatalf("chunk %d has index %d count %d", index, chunk.Index, chunk.Count)
		}
		part, err := base64.StdEncoding.DecodeString(chunk.Data)
		if err != nil {
			t.Fatal(err)
		}
		rebuilt = append(rebuilt, part...)
	}
	if !bytes.Equal(rebuilt, line) {
		t.Fatal("reassembled chunks do not match the original line")
	}
}
