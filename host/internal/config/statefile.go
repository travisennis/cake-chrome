package config

import (
	"errors"
	"fmt"
	"io"
	"os"
)

var errStateFileSymlink = errors.New("state file is a symlink")

// StateFileOptions describes one bounded state-file read. Label names the file
// contract in errors.
type StateFileOptions struct {
	Path      string
	Label     string
	MaxBytes  int64
	OwnerOnly bool
}

// ReadStateFile reads a bounded regular file without following a symlink. The
// boolean reports whether the file exists. When OwnerOnly is set, the file
// must have mode 0600 before any content is read. On Unix, opening with
// O_NOFOLLOW and rechecking the opened descriptor closes the Lstat-to-read
// race.
func ReadStateFile(options StateFileOptions) ([]byte, bool, error) {
	file, err := openStateFile(options.Path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		if errors.Is(err, errStateFileSymlink) {
			return nil, false, fmt.Errorf("%s %s is a symlink", options.Label, options.Path)
		}
		return nil, false, err
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return nil, false, err
	}
	if !info.Mode().IsRegular() {
		return nil, false, fmt.Errorf("%s %s is not a regular file", options.Label, options.Path)
	}
	if options.OwnerOnly && info.Mode().Perm() != 0o600 {
		return nil, false, fmt.Errorf("%s %s has permissions %04o; expected 0600", options.Label, options.Path, info.Mode().Perm())
	}
	if info.Size() > options.MaxBytes {
		return nil, false, fmt.Errorf("%s %s exceeds %d bytes", options.Label, options.Path, options.MaxBytes)
	}
	raw, err := io.ReadAll(io.LimitReader(file, options.MaxBytes+1))
	if err != nil {
		return nil, false, err
	}
	if int64(len(raw)) > options.MaxBytes {
		return nil, false, fmt.Errorf("%s %s exceeds %d bytes", options.Label, options.Path, options.MaxBytes)
	}
	return raw, true, nil
}
