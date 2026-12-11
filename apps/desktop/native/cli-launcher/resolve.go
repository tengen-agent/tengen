package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// Packaged layout (see apps/desktop/scripts/prepare-pack.js):
//
//	<Resources>/cli-app/bin/<platform>-<arch>/tengen[.exe]   this launcher
//	<Resources>/coding-agent/dist/tengen-cli.mjs             the bundled CLI
//	<Resources>/../Tengen[.exe] or <Resources>/../MacOS/Tengen the Electron executable
//
// The launcher runs the bundled CLI with Electron's embedded Node
// (ELECTRON_RUN_AS_NODE=1), so the package does not carry a second
// JavaScript runtime.
const (
	cliEntryRelative   = "coding-agent/dist/tengen-cli.mjs"
	packageDirRelative = "coding-agent"
	productName        = "Tengen"
	defaultConfigDir   = ".tengen"
	bootstrapFileName  = "home-pointer.json"
)

// host is everything the resolution reads from the machine; tests replace it.
type host struct {
	goos          string
	self          string
	getenv        func(string) string
	homeDir       func() (string, error)
	userConfigDir func() (string, error)
	isFile        func(string) bool
	readFile      func(string) ([]byte, error)
}

type launchPlan struct {
	electron   string
	entry      string
	packageDir string
}

var errNotFound = errors.New("cannot locate the Tengen desktop app; open Tengen once and retry")

// resourcesDirForLauncher maps <Resources>/cli-app/bin/<tag>/tengen to <Resources>.
func resourcesDirForLauncher(launcher string) string {
	dir := filepath.Dir(launcher)
	for i := 0; i < 3; i++ {
		dir = filepath.Dir(dir)
	}
	return dir
}

func electronForResources(goos string, resources string) string {
	appDir := filepath.Dir(resources)
	switch goos {
	case "darwin":
		return filepath.Join(appDir, "MacOS", productName)
	case "windows":
		return filepath.Join(appDir, productName+".exe")
	default:
		return filepath.Join(appDir, productName)
	}
}

type bootstrapPointer struct {
	SchemaVersion int    `json:"schemaVersion"`
	TengenHome    string `json:"tengenHome"`
}

func expandTilde(h host, value string) string {
	if value == "~" || strings.HasPrefix(value, "~/") || strings.HasPrefix(value, `~\`) {
		if home, err := h.homeDir(); err == nil {
			if value == "~" {
				return home
			}
			return filepath.Join(home, value[2:])
		}
	}
	return value
}

func readBootstrapPointerHome(h host) string {
	var bootstrapDir string
	if explicit := strings.TrimSpace(h.getenv("TENGEN_BOOTSTRAP_CONFIG_DIR")); explicit != "" {
		bootstrapDir = expandTilde(h, explicit)
	} else if h.userConfigDir != nil {
		if baseDir, err := h.userConfigDir(); err == nil && strings.TrimSpace(baseDir) != "" {
			bootstrapDir = filepath.Join(baseDir, productName)
		}
	}
	if bootstrapDir == "" {
		return ""
	}
	data, err := h.readFile(filepath.Join(bootstrapDir, bootstrapFileName))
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
	return expandTilde(h, trimmed)
}

func tengenHome(h host) string {
	if explicit := strings.TrimSpace(h.getenv("TENGEN_HOME")); explicit != "" {
		return expandTilde(h, explicit)
	}
	if name := strings.TrimSpace(h.getenv("TENGEN_CONFIG_DIR")); name != "" {
		home, err := h.homeDir()
		if err != nil {
			return ""
		}
		return filepath.Join(home, name)
	}
	if fromPointer := readBootstrapPointerHome(h); fromPointer != "" {
		return fromPointer
	}
	home, err := h.homeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, defaultConfigDir)
}

type desktopConfig struct {
	TengenAppPath    string `json:"tengenAppPath"`
	TengenCliAppPath string `json:"tengenCliAppPath"`
}

// readDesktopConfig reads the paths Desktop persists on every start. It is the
// only way to find the app when this launcher has been copied elsewhere and the
// caller's environment does not carry TENGEN_CLI_APP_PATH (e.g. a user terminal).
func readDesktopConfig(h host) desktopConfig {
	home := tengenHome(h)
	if home == "" {
		return desktopConfig{}
	}
	data, err := h.readFile(filepath.Join(home, "desktop-config.json"))
	if err != nil {
		return desktopConfig{}
	}
	var config desktopConfig
	if json.Unmarshal(data, &config) != nil {
		return desktopConfig{}
	}
	return config
}

// resolveLaunchPlan picks the first launcher location whose layout contains the
// bundled CLI. The launcher's own location wins; copies (~/.tengen/agent/bin/tengen.exe,
// sandbox shim directories) fall back to the original location Desktop advertises.
func resolveLaunchPlan(h host) (launchPlan, error) {
	config := readDesktopConfig(h)
	candidates := []string{h.self, h.getenv("TENGEN_CLI_APP_PATH"), config.TengenCliAppPath}
	electronFallbacks := []string{h.getenv("TENGEN_DESKTOP_EXE"), config.TengenAppPath}
	for _, launcher := range candidates {
		if launcher == "" {
			continue
		}
		resources := resourcesDirForLauncher(launcher)
		entry := filepath.Join(resources, filepath.FromSlash(cliEntryRelative))
		if !h.isFile(entry) {
			continue
		}
		electron := electronForResources(h.goos, resources)
		if !h.isFile(electron) {
			electron = ""
			for _, fallback := range electronFallbacks {
				if fallback != "" && h.isFile(fallback) {
					electron = fallback
					break
				}
			}
			if electron == "" {
				continue
			}
		}
		return launchPlan{
			electron:   electron,
			entry:      entry,
			packageDir: filepath.Join(resources, filepath.FromSlash(packageDirRelative)),
		}, nil
	}
	return launchPlan{}, errNotFound
}

// childEnvironment runs Electron as plain Node and points coding-agent at the
// staged package directory unless the caller chose one explicitly.
func childEnvironment(base []string, plan launchPlan) []string {
	env := make([]string, 0, len(base)+2)
	hasPackageDir := false
	for _, entry := range base {
		key, _, _ := strings.Cut(entry, "=")
		if strings.EqualFold(key, "ELECTRON_RUN_AS_NODE") {
			continue
		}
		if strings.EqualFold(key, "TENGEN_PACKAGE_DIR") {
			hasPackageDir = true
		}
		env = append(env, entry)
	}
	env = append(env, "ELECTRON_RUN_AS_NODE=1")
	if !hasPackageDir {
		env = append(env, "TENGEN_PACKAGE_DIR="+plan.packageDir)
	}
	return env
}

func defaultHost(goos string) host {
	self, err := os.Executable()
	if err == nil {
		if resolved, resolveErr := filepath.EvalSymlinks(self); resolveErr == nil {
			self = resolved
		}
	}
	return host{
		goos:          goos,
		self:          self,
		getenv:        os.Getenv,
		homeDir:       os.UserHomeDir,
		userConfigDir: os.UserConfigDir,
		isFile: func(path string) bool {
			info, statErr := os.Stat(path)
			return statErr == nil && !info.IsDir()
		},
		readFile: os.ReadFile,
	}
}
