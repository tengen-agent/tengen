package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	defaultTengenConfigDirName = ".tengen"
	bootstrapDirName           = "Tengen"
	bootstrapPointerFileName   = "home-pointer.json"
)

type bootstrapPointer struct {
	SchemaVersion int    `json:"schemaVersion"`
	TengenHome    string `json:"tengenHome"`
}

func resolveBootstrapPointerHome(home string) string {
	var bootstrapDir string
	if explicit := strings.TrimSpace(os.Getenv("TENGEN_BOOTSTRAP_CONFIG_DIR")); explicit != "" {
		bootstrapDir = expandTilde(explicit, home)
	} else if baseDir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(baseDir) != "" {
		bootstrapDir = filepath.Join(baseDir, bootstrapDirName)
	}
	if bootstrapDir == "" {
		return ""
	}
	data, err := os.ReadFile(filepath.Join(bootstrapDir, bootstrapPointerFileName))
	if err != nil {
		return ""
	}
	var pointer bootstrapPointer
	if json.Unmarshal(data, &pointer) != nil || pointer.SchemaVersion != 1 {
		return ""
	}
	trimmed := strings.TrimSpace(pointer.TengenHome)
	if trimmed == "" {
		return ""
	}
	return expandTilde(trimmed, home)
}

// resolveTengenHome follows the workspace-wide priority:
// TENGEN_HOME > TENGEN_CONFIG_DIR > home-pointer.json > ~/.tengen.
func resolveTengenHome() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home dir: %w", err)
	}
	if explicit := strings.TrimSpace(os.Getenv("TENGEN_HOME")); explicit != "" {
		return expandTilde(explicit, home), nil
	}
	if configDir := strings.TrimSpace(os.Getenv("TENGEN_CONFIG_DIR")); configDir != "" {
		return filepath.Join(home, configDir), nil
	}
	if fromPointer := resolveBootstrapPointerHome(home); fromPointer != "" {
		return fromPointer, nil
	}
	return filepath.Join(home, defaultTengenConfigDirName), nil
}
