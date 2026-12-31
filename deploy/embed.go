// Package deploy carries the rendered bundle, so headlamp-install applies exactly the install.yaml of
// the commit it was built from and downloads no manifest.
package deploy

import _ "embed"

//go:embed install.yaml
var InstallYAML []byte
