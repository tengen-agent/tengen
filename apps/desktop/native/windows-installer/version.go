package main

// Build-time metadata injected by build-inno-installer.mjs via -ldflags -X.
// Default values keep `go test` and local preview runs self-contained.
var (
	appVersion = "0.0.0"
	appArch    = "x64"
	// Must match AppId in apps/desktop/build/installer.iss (without Inno's leading '{' escape).
	appID = "{3C18E870-2D54-4C2B-A7A6-3E4BD15F37EB}"
)
