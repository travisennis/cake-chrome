//go:build unix

// Package native is the Chrome native-messaging shim. It relays framed messages
// to the detached daemon and chunks host messages that exceed Chrome's outbound
// limit.
package native

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"syscall"
	"time"

	"github.com/travisennis/cake-chrome/host/internal/config"
	"github.com/travisennis/cake-chrome/host/internal/protocol"
	"github.com/travisennis/cake-chrome/host/internal/version"
)

const daemonStartTimeout = 5 * time.Second

func Run(ctx context.Context, root string, in io.Reader, out io.Writer) error {
	socket, err := Ensure(ctx, root)
	if err != nil {
		return err
	}
	conn, err := net.Dial("unix", socket)
	if err != nil {
		return fmt.Errorf("connect to host: %w", err)
	}
	defer func() { _ = conn.Close() }()

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	errs := make(chan error, 2)
	go func() { errs <- pumpClient(in, conn) }()
	go func() { errs <- pumpDaemon(conn, out) }()

	select {
	case err := <-errs:
		_ = conn.Close()
		cancel()
		if err != nil {
			return err
		}
		return nil
	case <-ctx.Done():
		_ = conn.Close()
		return ctx.Err()
	}
}

func Ensure(ctx context.Context, root string) (string, error) {
	socket := config.SocketPath(root)
	if conn, err := net.DialTimeout("unix", socket, 250*time.Millisecond); err == nil {
		_ = conn.Close()
		if daemonCurrent(root) {
			return socket, nil
		}
		if os.Getenv("CAKE_CHROME_NO_AUTOSTART") == "1" {
			return "", errors.New("the running cake-chrome host daemon is a different build and autostart is disabled; run cake-chrome-host daemon stop")
		}
		_, stopped, err := config.StopDaemon(root, config.DefaultDaemonTimeout)
		if err != nil {
			return "", fmt.Errorf("stop stale host daemon: %w", err)
		}
		if !stopped {
			if conn, err := net.DialTimeout("unix", socket, 250*time.Millisecond); err == nil {
				_ = conn.Close()
				return "", errors.New("the running cake-chrome host daemon is a different build and did not stop; run cake-chrome-host daemon stop")
			}
		}
	} else if os.Getenv("CAKE_CHROME_NO_AUTOSTART") == "1" {
		return "", errors.New("cake-chrome host is not running and autostart is disabled")
	}
	if err := config.EnsureRoot(root); err != nil {
		return "", err
	}
	logFile, err := config.OpenLog(root)
	if err != nil {
		return "", fmt.Errorf("open host log: %w", err)
	}
	defer func() { _ = logFile.Close() }()
	executable, err := os.Executable()
	if err != nil {
		return "", err
	}
	cmd := exec.Command(executable, "daemon", "run")
	cmd.Env = append(os.Environ(), "CAKE_CHROME_STATE_DIR="+root)
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.Stdin = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("start host: %w", err)
	}
	deadline := time.Now().Add(daemonStartTimeout)
	for time.Now().Before(deadline) {
		if err := ctx.Err(); err != nil {
			_ = cmd.Process.Kill()
			return "", err
		}
		if conn, err := net.DialTimeout("unix", socket, 250*time.Millisecond); err == nil {
			_ = conn.Close()
			_ = cmd.Process.Release()
			return socket, nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	_, _ = cmd.Process.Wait()
	return "", fmt.Errorf("host did not start; see %s", config.LogPath(root))
}

func daemonCurrent(root string) bool {
	state, err := config.ReadDaemonState(root)
	if err != nil {
		return false
	}
	return state.Matches(version.Value)
}

func pumpClient(in io.Reader, conn net.Conn) error {
	for {
		payload, err := ReadFrame(in, protocol.MaxExtensionMessage)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return fmt.Errorf("read extension message: %w", err)
		}
		var compact bytes.Buffer
		if err := json.Compact(&compact, payload); err != nil {
			return fmt.Errorf("extension message is not JSON: %w", err)
		}
		if _, err := conn.Write(append(compact.Bytes(), '\n')); err != nil {
			return fmt.Errorf("write host: %w", err)
		}
	}
}

func pumpDaemon(conn net.Conn, out io.Writer) error {
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 64<<10), protocol.MaxSocketLine)
	for scanner.Scan() {
		line := append([]byte(nil), scanner.Bytes()...)
		if len(line) == 0 {
			continue
		}
		if len(line) <= protocol.MaxHostMessage-1024 {
			if err := WriteFrame(out, line); err != nil {
				return err
			}
			continue
		}
		chunks, err := ChunkLine(line)
		if err != nil {
			return err
		}
		for _, chunk := range chunks {
			raw, err := json.Marshal(chunk)
			if err != nil {
				return err
			}
			if err := WriteFrame(out, raw); err != nil {
				return err
			}
		}
	}
	if err := scanner.Err(); err != nil && !errors.Is(err, net.ErrClosed) {
		return fmt.Errorf("read host: %w", err)
	}
	return nil
}

func ChunkLine(line []byte) ([]protocol.Chunk, error) {
	if len(line) == 0 {
		return nil, errors.New("cannot chunk an empty message")
	}
	count := (len(line) + protocol.ChunkRawBytes - 1) / protocol.ChunkRawBytes
	if count > 1_000 {
		return nil, errors.New("message is too large to chunk")
	}
	id := chunkID()
	chunks := make([]protocol.Chunk, 0, count)
	for index := 0; index < count; index++ {
		start := index * protocol.ChunkRawBytes
		end := start + protocol.ChunkRawBytes
		if end > len(line) {
			end = len(line)
		}
		chunks = append(chunks, protocol.Chunk{
			V:       protocol.Version,
			Type:    "chunk",
			ChunkID: id,
			Index:   index,
			Count:   count,
			Data:    base64.StdEncoding.EncodeToString(line[start:end]),
		})
	}
	return chunks, nil
}

func chunkID() string {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return fmt.Sprintf("chunk-%d", time.Now().UnixNano())
	}
	return "chunk-" + hex.EncodeToString(raw[:])
}

func ReadFrame(r io.Reader, limit uint32) ([]byte, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return nil, err
	}
	size := binary.NativeEndian.Uint32(header[:])
	if size == 0 {
		return nil, errors.New("empty native message")
	}
	if size > limit {
		return nil, fmt.Errorf("native message is %d bytes; limit is %d", size, limit)
	}
	payload := make([]byte, size)
	if _, err := io.ReadFull(r, payload); err != nil {
		return nil, err
	}
	return payload, nil
}

func WriteFrame(w io.Writer, payload []byte) error {
	if len(payload) == 0 {
		return errors.New("empty native message")
	}
	if len(payload) > protocol.MaxHostMessage {
		return fmt.Errorf("native message is %d bytes; limit is %d", len(payload), protocol.MaxHostMessage)
	}
	var header [4]byte
	binary.NativeEndian.PutUint32(header[:], uint32(len(payload)))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err := w.Write(payload)
	return err
}
