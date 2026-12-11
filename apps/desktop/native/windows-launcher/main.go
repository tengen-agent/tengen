package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	executableName    = "Tengen.exe"
	bootstrapDirName  = "Tengen"
	bootstrapFileName = "home-pointer.json"
)

var versionPattern = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$`)

type versionPointer struct {
	Version         string `json:"version"`
	PreviousVersion string `json:"previousVersion,omitempty"`
	Pending         bool   `json:"pending,omitempty"`
}

type bootstrapPointer struct {
	SchemaVersion        int    `json:"schemaVersion"`
	TengenHome           string `json:"tengenHome,omitempty"`
	UpdateDirsFollowHome *bool  `json:"updateDirsFollowHome,omitempty"`
	UpdateStoreRoot      string `json:"updateStoreRoot,omitempty"`
}

func isValidVersion(version string) bool {
	return version != "." && version != ".." && versionPattern.MatchString(version)
}

func readPointer(path string) (versionPointer, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return versionPointer{}, err
	}
	var pointer versionPointer
	if err := json.Unmarshal(data, &pointer); err != nil {
		return versionPointer{}, err
	}
	if !isValidVersion(pointer.Version) {
		return versionPointer{}, errors.New("invalid version pointer")
	}
	if pointer.PreviousVersion != "" && !isValidVersion(pointer.PreviousVersion) {
		return versionPointer{}, errors.New("invalid previous version pointer")
	}
	return pointer, nil
}

func executableForVersion(root string, version string) string {
	return filepath.Join(root, "versions", version, executableName)
}

func existingExecutable(root string, version string) string {
	if !isValidVersion(version) {
		return ""
	}
	target := executableForVersion(root, version)
	info, err := os.Stat(target)
	if err != nil || info.IsDir() {
		return ""
	}
	return target
}

func writePointer(path string, pointer versionPointer) {
	data, err := json.Marshal(pointer)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(path), 0o755)
	_ = os.WriteFile(path, append(data, '\n'), 0o644)
}

func resolveStoreRootFromBootstrapDir(bootstrapDir string) string {
	if strings.TrimSpace(bootstrapDir) == "" {
		return ""
	}
	data, err := os.ReadFile(filepath.Join(bootstrapDir, bootstrapFileName))
	if err != nil {
		return ""
	}
	var pointer bootstrapPointer
	if json.Unmarshal(data, &pointer) != nil || pointer.SchemaVersion != 1 {
		return ""
	}
	followHome := pointer.UpdateDirsFollowHome
	if followHome != nil && !*followHome {
		if explicit := strings.TrimSpace(pointer.UpdateStoreRoot); explicit != "" {
			return explicit
		}
	}
	if (followHome != nil && *followHome) || strings.TrimSpace(pointer.TengenHome) != "" {
		if home := strings.TrimSpace(pointer.TengenHome); home != "" {
			return filepath.Join(home, "updates", "store")
		}
	}
	if explicit := strings.TrimSpace(pointer.UpdateStoreRoot); explicit != "" {
		return explicit
	}
	return ""
}

func resolveFromStoreRoot(storeRoot string) string {
	if strings.TrimSpace(storeRoot) == "" {
		return ""
	}
	pointerPath := filepath.Join(storeRoot, "current.json")
	if pointer, err := readPointer(pointerPath); err == nil {
		if pointer.Pending {
			if previous := existingExecutable(storeRoot, pointer.PreviousVersion); previous != "" {
				writePointer(pointerPath, versionPointer{Version: pointer.PreviousVersion})
				return previous
			}
			_ = os.Remove(pointerPath)
		} else if target := existingExecutable(storeRoot, pointer.Version); target != "" {
			return target
		}
	}
	return ""
}

func resolveLaunchTarget(installRoot string, localRoot string, extraStoreRoots ...string) string {
	seen := make(map[string]struct{}, len(extraStoreRoots)+1)
	candidates := make([]string, 0, len(extraStoreRoots)+1)
	for _, root := range extraStoreRoots {
		trimmed := strings.TrimSpace(root)
		if trimmed == "" {
			continue
		}
		cleaned := filepath.Clean(trimmed)
		if _, dup := seen[cleaned]; dup {
			continue
		}
		seen[cleaned] = struct{}{}
		candidates = append(candidates, cleaned)
	}
	if trimmed := strings.TrimSpace(localRoot); trimmed != "" {
		cleaned := filepath.Clean(trimmed)
		if _, dup := seen[cleaned]; !dup {
			candidates = append(candidates, cleaned)
		}
	}

	for _, storeRoot := range candidates {
		if target := resolveFromStoreRoot(storeRoot); target != "" {
			return target
		}
	}

	bundledPointer, err := readPointer(filepath.Join(installRoot, "current.json"))
	if err != nil {
		return ""
	}
	return existingExecutable(installRoot, bundledPointer.Version)
}

func startDetached(target string, args []string) error {
	command := exec.Command(target, args...)
	command.Dir = filepath.Dir(target)
	// Do NOT set HideWindow / STARTF_USESHOWWINDOW+SW_HIDE.
	// That overrides the child GUI process's first ShowWindow and leaves the
	// Electron main window with WS_VISIBLE cleared (tray-only, no UI).
	// Launcher itself is built with -H=windowsgui so no console flashes.
	if err := command.Start(); err != nil {
		return err
	}
	return command.Process.Release()
}

func main() {
	launcherPath, err := os.Executable()
	if err != nil {
		return
	}
	localAppData, err := os.UserCacheDir()
	if err != nil {
		return
	}
	installRoot := filepath.Dir(launcherPath)
	localRoot := filepath.Join(localAppData, "Tengen")
	var configuredStoreRoot string
	if strings.TrimSpace(os.Getenv("TENGEN_CONFIG_DIR")) == "" || strings.TrimSpace(os.Getenv("TENGEN_HOME")) != "" {
		if explicitBootstrap := strings.TrimSpace(os.Getenv("TENGEN_BOOTSTRAP_CONFIG_DIR")); explicitBootstrap != "" {
			configuredStoreRoot = resolveStoreRootFromBootstrapDir(explicitBootstrap)
		} else if userConfigDir, cfgErr := os.UserConfigDir(); cfgErr == nil {
			configuredStoreRoot = resolveStoreRootFromBootstrapDir(filepath.Join(userConfigDir, bootstrapDirName))
		}
	}
	target := resolveLaunchTarget(installRoot, localRoot, configuredStoreRoot)
	if target == "" {
		return
	}
	_ = startDetached(target, os.Args[1:])
}
