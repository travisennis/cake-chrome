package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	environmentFileName    = "env"
	maxEnvironmentFileSize = 64 << 10
	maxEnvironmentEntries  = 256
	maxEnvironmentValue    = 32 << 10
)

// EnvironmentPath returns the host-owned environment file for Cake children.
func EnvironmentPath(root string) string {
	return filepath.Join(root, environmentFileName)
}

// ValidEnvironmentName reports whether name is a conventional environment
// variable name.
func ValidEnvironmentName(name string) bool {
	if name == "" {
		return false
	}
	for index := 0; index < len(name); index++ {
		value := name[index]
		switch {
		case value >= 'A' && value <= 'Z':
		case value >= 'a' && value <= 'z':
		case index > 0 && value >= '0' && value <= '9':
		case index > 0 && value == '_':
		default:
			return false
		}
	}
	return true
}

// LoadEnvironment reads the private environment file. The boolean reports
// whether the file exists. Values are never logged by this package.
func LoadEnvironment(root string) (map[string]string, bool, error) {
	path := EnvironmentPath(root)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return map[string]string{}, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, false, fmt.Errorf("private environment file %s is a symlink", path)
	}
	if !info.Mode().IsRegular() {
		return nil, false, fmt.Errorf("private environment file %s is not a regular file", path)
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, false, fmt.Errorf("private environment file %s has permissions %04o; expected 0600", path, info.Mode().Perm())
	}
	if info.Mode().Perm()&0o400 == 0 {
		return nil, false, fmt.Errorf("private environment file %s is not readable by its owner", path)
	}
	if info.Size() > maxEnvironmentFileSize {
		return nil, false, fmt.Errorf("private environment file %s exceeds %d bytes", path, maxEnvironmentFileSize)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, false, err
	}
	values := make(map[string]string)
	for index, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSuffix(line, "\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		separator := strings.IndexByte(line, '=')
		if separator < 0 {
			return nil, false, fmt.Errorf("%s:%d: expected NAME=VALUE", path, index+1)
		}
		name := strings.TrimSpace(line[:separator])
		value := strings.TrimSpace(line[separator+1:])
		if !ValidEnvironmentName(name) {
			return nil, false, fmt.Errorf("%s:%d: invalid environment variable name", path, index+1)
		}
		if value == "" {
			return nil, false, fmt.Errorf("%s:%d: %s has an empty value", path, index+1, name)
		}
		if len(value) > maxEnvironmentValue {
			return nil, false, fmt.Errorf("%s:%d: %s value exceeds %d bytes", path, index+1, name, maxEnvironmentValue)
		}
		if strings.ContainsRune(value, '\x00') {
			return nil, false, fmt.Errorf("%s:%d: %s value contains a NUL byte", path, index+1, name)
		}
		if _, exists := values[name]; exists {
			return nil, false, fmt.Errorf("%s:%d: duplicate environment variable %s", path, index+1, name)
		}
		if len(values) >= maxEnvironmentEntries {
			return nil, false, fmt.Errorf("private environment file %s is limited to %d entries", path, maxEnvironmentEntries)
		}
		values[name] = value
	}
	return values, true, nil
}

// MergeEnvironment applies overrides over base and returns a deterministic
// environment slice. Overrides win over same-named inherited values.
func MergeEnvironment(base []string, overrides map[string]string) []string {
	values := make(map[string]string, len(base)+len(overrides))
	for _, entry := range base {
		separator := strings.IndexByte(entry, '=')
		if separator <= 0 {
			continue
		}
		values[entry[:separator]] = entry[separator+1:]
	}
	for name, value := range overrides {
		values[name] = value
	}
	names := make([]string, 0, len(values))
	for name := range values {
		names = append(names, name)
	}
	sort.Strings(names)
	environment := make([]string, 0, len(names))
	for _, name := range names {
		environment = append(environment, name+"="+values[name])
	}
	return environment
}

// Environment returns the process environment overlaid with the private file.
func Environment(root string) ([]string, error) {
	values, _, err := LoadEnvironment(root)
	if err != nil {
		return nil, err
	}
	return MergeEnvironment(os.Environ(), values), nil
}

// SetEnvironmentValue writes one value to the private environment file.
// The boolean reports whether the name already existed.
func SetEnvironmentValue(root, name, value string) (bool, error) {
	if err := validateEnvironmentValue(name, value); err != nil {
		return false, err
	}
	values, _, err := LoadEnvironment(root)
	if err != nil {
		return false, err
	}
	_, existed := values[name]
	if !existed && len(values) >= maxEnvironmentEntries {
		return false, fmt.Errorf("private environment file is limited to %d entries", maxEnvironmentEntries)
	}
	values[name] = value
	if err := writeEnvironment(root, values); err != nil {
		return false, err
	}
	return existed, nil
}

// UnsetEnvironmentValue removes one value from the private environment file.
// The boolean reports whether a value was removed.
func UnsetEnvironmentValue(root, name string) (bool, error) {
	if !ValidEnvironmentName(name) {
		return false, errors.New("invalid environment variable name")
	}
	values, present, err := LoadEnvironment(root)
	if err != nil {
		return false, err
	}
	if !present {
		return false, nil
	}
	if _, exists := values[name]; !exists {
		return false, nil
	}
	delete(values, name)
	if len(values) == 0 {
		if err := os.Remove(EnvironmentPath(root)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return false, err
		}
		return true, nil
	}
	if err := writeEnvironment(root, values); err != nil {
		return false, err
	}
	return true, nil
}

func validateEnvironmentValue(name, value string) error {
	if !ValidEnvironmentName(name) {
		return errors.New("invalid environment variable name")
	}
	if value == "" {
		return errors.New("environment value is empty")
	}
	if strings.ContainsAny(value, "\r\n") {
		return errors.New("environment value must be one line")
	}
	if strings.ContainsRune(value, '\x00') {
		return errors.New("environment value must not contain a NUL byte")
	}
	if len(value) > maxEnvironmentValue {
		return fmt.Errorf("environment value exceeds %d bytes", maxEnvironmentValue)
	}
	return nil
}

func writeEnvironment(root string, values map[string]string) error {
	if err := EnsureRoot(root); err != nil {
		return err
	}
	if len(values) > maxEnvironmentEntries {
		return fmt.Errorf("private environment file is limited to %d entries", maxEnvironmentEntries)
	}
	for name, value := range values {
		if err := validateEnvironmentValue(name, value); err != nil {
			return err
		}
	}
	names := make([]string, 0, len(values))
	for name := range values {
		names = append(names, name)
	}
	sort.Strings(names)
	var builder strings.Builder
	builder.WriteString("# Cake Chrome private environment. Do not commit.\n")
	for _, name := range names {
		builder.WriteString(name)
		builder.WriteByte('=')
		builder.WriteString(values[name])
		builder.WriteByte('\n')
	}
	tmp, err := os.CreateTemp(root, ".env-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.WriteString(builder.String()); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpPath, EnvironmentPath(root))
}
