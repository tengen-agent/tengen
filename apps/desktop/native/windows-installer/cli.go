package main

import (
	"encoding/json"
	"errors"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type ExecutionMode int

const (
	ModeWebViewUI ExecutionMode = iota
	ModeSilentPassthrough
	ModeClassicInno
	ModePreviewUI
)

// DetectMode decides how the installer wrapper should run based on CLI flags.
// Background updates (/TENGENUPDATE=true) and any silent/unattended Inno flags
// bypass WebView2 completely and forward directly to the embedded Inno binary.
func DetectMode(args []string) ExecutionMode {
	for _, raw := range args {
		arg := strings.TrimSpace(raw)
		upper := strings.ToUpper(arg)
		switch {
		case upper == "--PREVIEW" || upper == "/PREVIEW":
			return ModePreviewUI
		case upper == "--CLASSIC" || upper == "/CLASSIC":
			return ModeClassicInno
		case upper == "/VERYSILENT" ||
			upper == "/SILENT" ||
			upper == "/HELP" ||
			upper == "/?" ||
			strings.HasPrefix(upper, "/TENGENUPDATE="):
			if strings.HasPrefix(upper, "/TENGENUPDATE=") && upper != "/TENGENUPDATE=TRUE" {
				continue
			}
			return ModeSilentPassthrough
		}
	}
	return ModeWebViewUI
}

// BuildPassthroughArgs prepares arguments when forwarding directly to the
// extracted Inno Setup executable. For non-background installs, it injects
// /TENGENOUTEREXE so Inno's SeedUpdaterDifferentialCache caches the outer EXE
// matching latest.yml and .blockmap.
func BuildPassthroughArgs(args []string, outerExePath string) []string {
	forwarded := make([]string, 0, len(args)+1)
	isBackground := false
	hasOuterExe := false
	for _, arg := range args {
		upper := strings.ToUpper(strings.TrimSpace(arg))
		if upper == "--CLASSIC" || upper == "/CLASSIC" {
			continue
		}
		if upper == "/TENGENUPDATE=TRUE" {
			isBackground = true
		}
		if strings.HasPrefix(upper, "/TENGENOUTEREXE=") {
			hasOuterExe = true
		}
		forwarded = append(forwarded, arg)
	}
	if !isBackground && !hasOuterExe && strings.TrimSpace(outerExePath) != "" {
		forwarded = append(forwarded, "/TENGENOUTEREXE="+outerExePath)
	}
	return forwarded
}

// InstallOptions holds user selections gathered in the WebView2 UI.
type InstallOptions struct {
	InstallDir        string
	DataDir           string
	UpdateCacheDir    string
	CreateDesktopIcon bool
	ProgressFilePath  string
	LogFilePath       string
	OuterExePath      string
}

// BuildWebViewInstallArgs constructs the silent Inno Setup command line driven
// by the custom WebView2 UI.
func BuildWebViewInstallArgs(opts InstallOptions) []string {
	tasksArg := "/MERGETASKS=!desktopicon"
	if opts.CreateDesktopIcon {
		tasksArg = "/MERGETASKS=desktopicon"
	}
	args := []string{
		"/VERYSILENT",
		"/SUPPRESSMSGBOXES",
		"/NORESTART",
		"/CLOSEAPPLICATIONS",
		"/NORESTARTAPPLICATIONS",
		"/SP-",
		"/DIR=" + opts.InstallDir,
		tasksArg,
	}
	if opts.DataDir != "" {
		args = append(args, "/TENGENDATADIR="+opts.DataDir)
	}
	if opts.UpdateCacheDir != "" {
		args = append(args, "/TENGENUPDATECACHEDIR="+opts.UpdateCacheDir)
	}
	if opts.ProgressFilePath != "" {
		args = append(args, "/TENGENPROGRESS="+opts.ProgressFilePath)
	}
	if opts.OuterExePath != "" {
		args = append(args, "/TENGENOUTEREXE="+opts.OuterExePath)
	}
	if opts.LogFilePath != "" {
		args = append(args, "/LOG="+opts.LogFilePath)
	}
	return args
}

// ParseProgressFile parses Inno Setup's "current,max" progress text into [0, 100].
func ParseProgressFile(content string) (int, bool) {
	trimmed := strings.TrimSpace(content)
	if trimmed == "" {
		return 0, false
	}
	parts := strings.Split(trimmed, ",")
	if len(parts) != 2 {
		return 0, false
	}
	current, errA := strconv.ParseInt(strings.TrimSpace(parts[0]), 10, 64)
	maximum, errB := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 64)
	if errA != nil || errB != nil || maximum <= 0 {
		return 0, false
	}
	if current < 0 {
		return 0, true
	}
	if current >= maximum {
		return 100, true
	}
	return int((current * 100) / maximum), true
}

// NormalizePickedDir appends "\Tengen" when the user picks a generic container
// folder (such as "D:\Apps") so Tengen files stay isolated inside their own
// directory, matching Inno Setup's AppendDefaultDirName behavior.
func NormalizePickedDir(selected string) string {
	trimmed := strings.TrimSpace(selected)
	if trimmed == "" {
		return ""
	}
	cleaned := strings.TrimRight(trimmed, `\/`)
	// Preserve drive root like "D:" -> "D:\Tengen"
	if len(cleaned) == 2 && cleaned[1] == ':' {
		return cleaned + `\Tengen`
	}
	slashNormalized := strings.ReplaceAll(cleaned, `\`, "/")
	if strings.EqualFold(path.Base(slashNormalized), "Tengen") {
		return cleaned
	}
	return cleaned + `\Tengen`
}

// ValidateWindowsInstallDir enforces basic Windows absolute path safety before
// passing /DIR to Inno Setup.
func ValidateWindowsInstallDir(dir string) error {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return errors.New("install directory cannot be empty")
	}
	if len(trimmed) < 3 || trimmed[1] != ':' || (trimmed[2] != '\\' && trimmed[2] != '/') {
		return errors.New("install directory must be an absolute Windows drive path")
	}
	drive := trimmed[0]
	if !((drive >= 'A' && drive <= 'Z') || (drive >= 'a' && drive <= 'z')) {
		return errors.New("install directory drive letter is invalid")
	}
	rest := trimmed[3:]
	if strings.Trim(rest, `\/ `) == "" {
		return errors.New("cannot install directly into a drive root")
	}
	if strings.ContainsAny(rest, `<>:"|?*`) {
		return errors.New("install directory contains invalid path characters")
	}
	return nil
}

// NormalizePickedDataDir appends "\TengenData" when the user picks a generic
// container folder (such as "D:\") unless it is already named ".tengen" or
// "TengenData".
func NormalizePickedDataDir(selected string) string {
	trimmed := strings.TrimSpace(selected)
	if trimmed == "" {
		return ""
	}
	cleaned := strings.TrimRight(trimmed, `\/`)
	if len(cleaned) == 2 && cleaned[1] == ':' {
		return cleaned + `\TengenData`
	}
	slashNormalized := strings.ReplaceAll(cleaned, `\`, "/")
	base := path.Base(slashNormalized)
	if strings.EqualFold(base, ".tengen") || strings.EqualFold(base, "TengenData") {
		return cleaned
	}
	return cleaned + `\TengenData`
}

func normalizeWindowsPathForOverlap(p string) string {
	slash := strings.ReplaceAll(strings.TrimSpace(p), "/", `\`)
	cleaned := strings.TrimRight(slash, `\`)
	return strings.ToLower(cleaned)
}

func windowsPathsOverlap(left string, right string) bool {
	a := normalizeWindowsPathForOverlap(left)
	b := normalizeWindowsPathForOverlap(right)
	if a == "" || b == "" {
		return false
	}
	return a == b || strings.HasPrefix(a, b+`\`) || strings.HasPrefix(b, a+`\`)
}

// ValidateWindowsDataDir validates a user-chosen TENGEN_HOME directory and
// prevents overlapping the application installation directory.
func ValidateWindowsDataDir(dataDir string, installDir string) error {
	if err := ValidateWindowsInstallDir(dataDir); err != nil {
		return err
	}
	if strings.TrimSpace(installDir) != "" && windowsPathsOverlap(dataDir, installDir) {
		return errors.New("data directory cannot overlap with install directory")
	}
	return nil
}

// HasExistingTengenData checks whether dir already looks like a Tengen home
// directory so the installer can inform the user that existing data will be reused.
func HasExistingTengenData(dir string) bool {
	cleaned := strings.TrimSpace(dir)
	if cleaned == "" {
		return false
	}
	if _, err := os.Stat(filepath.Join(cleaned, "desktop-config.json")); err == nil {
		return true
	}
	if info, err := os.Stat(filepath.Join(cleaned, "agent")); err == nil && info.IsDir() {
		return true
	}
	return false
}

type bootstrapPointerFile struct {
	SchemaVersion        int    `json:"schemaVersion"`
	TengenHome           string `json:"tengenHome"`
	UpdateDirsFollowHome bool   `json:"updateDirsFollowHome"`
	UpdateCacheDir       string `json:"updateCacheDir"`
	UpdateStoreRoot      string `json:"updateStoreRoot"`
	UpdatedAt            string `json:"updatedAt"`
}

// WriteBootstrapPointer writes <configBaseDir>\Tengen\home-pointer.json
// atomically so Desktop, CLI launcher, and windows-launcher resolve the chosen
// TENGEN_HOME and update directories immediately on first launch.
func WriteBootstrapPointer(configBaseDir string, dataDir string) error {
	cleanedDataDir := strings.TrimRight(strings.TrimSpace(dataDir), `\/`)
	if cleanedDataDir == "" || strings.TrimSpace(configBaseDir) == "" {
		return errors.New("bootstrap pointer directory and data directory are required")
	}
	pointerDir := filepath.Join(configBaseDir, "Tengen")
	if err := os.MkdirAll(pointerDir, 0o755); err != nil {
		return err
	}
	payload := bootstrapPointerFile{
		SchemaVersion:        1,
		TengenHome:           cleanedDataDir,
		UpdateDirsFollowHome: true,
		UpdateCacheDir:       filepath.Join(cleanedDataDir, "updates", "cache"),
		UpdateStoreRoot:      filepath.Join(cleanedDataDir, "updates", "store"),
		UpdatedAt:            time.Now().UTC().Format(time.RFC3339),
	}
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	targetPath := filepath.Join(pointerDir, "home-pointer.json")
	tmpPath := targetPath + ".tmp"
	if err := os.WriteFile(tmpPath, encoded, 0o644); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		_ = os.Remove(targetPath)
		if retryErr := os.Rename(tmpPath, targetPath); retryErr != nil {
			_ = os.Remove(tmpPath)
			return retryErr
		}
	}
	return nil
}

// MapOverallProgress maps extraction (0..12%) and Inno installation (12..98%)
// into a smooth unified percentage.
func MapOverallProgress(innoPercent int) int {
	if innoPercent < 0 {
		innoPercent = 0
	}
	if innoPercent > 100 {
		innoPercent = 100
	}
	return 12 + (innoPercent*86)/100
}
