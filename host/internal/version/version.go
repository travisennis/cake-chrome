// Package version reports the host build identity.
package version

var Value = "dev"

func String() string {
	return "cake-chrome-host " + Value
}
