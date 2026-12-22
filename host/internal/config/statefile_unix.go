//go:build unix

package config

import (
	"errors"
	"os"
	"syscall"
)

// openStateFile opens the final path component without following a symlink and
// without blocking on a FIFO, so the caller can reject non-regular files after
// inspecting the opened descriptor.
func openStateFile(path string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, syscall.ELOOP) {
		return nil, errStateFileSymlink
	}
	return file, err
}
