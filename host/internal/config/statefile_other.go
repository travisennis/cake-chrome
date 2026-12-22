//go:build !unix

package config

import "os"

// openStateFile rejects a symlink before opening. The native host is Unix-only,
// so the O_NOFOLLOW race-free path is used on supported builds.
func openStateFile(path string) (*os.File, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, errStateFileSymlink
	}
	return os.OpenFile(path, os.O_RDONLY, 0)
}
