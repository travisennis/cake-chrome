//go:build unix

package native

import (
	"bytes"
	"encoding/base64"
	"strings"
	"testing"

	"github.com/travisennis/cake-chrome/host/internal/protocol"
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
