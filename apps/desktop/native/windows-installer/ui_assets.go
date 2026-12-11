package main

import (
	"embed"
	"encoding/base64"
	"strings"
)

//go:embed ui/index.html ui/icon.png
var uiAssets embed.FS

// renderInstallerHTML returns the self-contained installer page with the
// embedded Tengen app icon inlined as a data URI.
func renderInstallerHTML() (string, error) {
	htmlBytes, err := uiAssets.ReadFile("ui/index.html")
	if err != nil {
		return "", err
	}
	iconBytes, err := uiAssets.ReadFile("ui/icon.png")
	if err != nil {
		return "", err
	}
	iconDataURI := "data:image/png;base64," + base64.StdEncoding.EncodeToString(iconBytes)
	return strings.ReplaceAll(string(htmlBytes), "__TENGEN_ICON_DATA_URI__", iconDataURI), nil
}
