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

// SameWindowsPath compares two Windows paths case-insensitively after
// normalizing separators and trailing slashes.
func SameWindowsPath(left string, right string) bool {
	a := normalizeWindowsPathForOverlap(left)
	b := normalizeWindowsPathForOverlap(right)
	return a != "" && a == b
}

// IsPathUnderWindowsDir reports whether candidate equals baseDir or sits inside
// baseDir (case-insensitive, separator-normalized).
func IsPathUnderWindowsDir(candidate string, baseDir string) bool {
	a := normalizeWindowsPathForOverlap(candidate)
	b := normalizeWindowsPathForOverlap(baseDir)
	if a == "" || b == "" {
		return false
	}
	return a == b || strings.HasPrefix(a, b+`\`)
}

// IsTengenExecutableUnderDir matches either <installDir>\Tengen.exe or
// <installDir>\versions\<version>\Tengen.exe so shortcut repair and process
// checks never touch unrelated executables.
func IsTengenExecutableUnderDir(execPath string, installDir string) bool {
	normalizedExec := normalizeWindowsPathForOverlap(execPath)
	normalizedDir := normalizeWindowsPathForOverlap(installDir)
	if normalizedExec == "" || normalizedDir == "" {
		return false
	}
	if normalizedExec == normalizedDir+`\tengen.exe` {
		return true
	}
	return IsVersionedTengenExecutableUnderStore(execPath, installDir)
}

// IsVersionedTengenExecutableUnderStore matches
// <storeRoot>\versions\<version>\Tengen.exe.
func IsVersionedTengenExecutableUnderStore(execPath string, storeRoot string) bool {
	normalizedExec := normalizeWindowsPathForOverlap(execPath)
	normalizedRoot := normalizeWindowsPathForOverlap(storeRoot)
	if normalizedExec == "" || normalizedRoot == "" {
		return false
	}
	prefix := normalizedRoot + `\versions\`
	if !strings.HasPrefix(normalizedExec, prefix) {
		return false
	}
	rest := strings.TrimPrefix(normalizedExec, prefix)
	parts := strings.Split(rest, `\`)
	return len(parts) == 2 && parts[0] != "" && parts[1] == "tengen.exe"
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

// ValidateWindowsMigrateDir validates a migration target directory against the
// current installation directory and active data directory.
func ValidateWindowsMigrateDir(newDir string, oldDir string, dataDir string) error {
	if err := ValidateWindowsInstallDir(newDir); err != nil {
		return err
	}
	if strings.TrimSpace(oldDir) != "" {
		if SameWindowsPath(newDir, oldDir) {
			return errors.New("migrate directory must be different from current install directory")
		}
		if windowsPathsOverlap(newDir, oldDir) {
			return errors.New("migrate directory cannot overlap with current install directory")
		}
	}
	if strings.TrimSpace(dataDir) != "" && windowsPathsOverlap(dataDir, newDir) {
		return errors.New("data directory cannot overlap with install directory")
	}
	return nil
}

// IsInstalledDirValid verifies that a registry-recorded installation directory
// still exists on disk and looks like a Tengen installation, preventing ghost
// registry entries from locking the user onto a deleted folder or detached drive.
func IsInstalledDirValid(dir string) bool {
	cleaned := strings.TrimSpace(dir)
	if cleaned == "" {
		return false
	}
	info, err := os.Stat(cleaned)
	if err != nil || !info.IsDir() {
		return false
	}
	if exeInfo, statErr := os.Stat(filepath.Join(cleaned, "Tengen.exe")); statErr == nil && !exeInfo.IsDir() {
		return true
	}
	if verInfo, statErr := os.Stat(filepath.Join(cleaned, "versions")); statErr == nil && verInfo.IsDir() {
		return true
	}
	entries, readErr := os.ReadDir(cleaned)
	if readErr != nil {
		return false
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		lower := strings.ToLower(entry.Name())
		if strings.HasPrefix(lower, "unins") && strings.HasSuffix(lower, ".exe") {
			return true
		}
	}
	return false
}

func isInnoUninstallerArtifact(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if !strings.HasPrefix(lower, "unins") {
		return false
	}
	return strings.HasSuffix(lower, ".exe") ||
		strings.HasSuffix(lower, ".dat") ||
		strings.HasSuffix(lower, ".msg")
}

// CleanupOldInstallDir removes only Tengen-owned installation artifacts from
// oldDir (Tengen.exe, current.json, versions/, unins*.{exe,dat,msg}) and
// removes oldDir itself only if it becomes empty, so unrelated user files are
// never deleted. Returns any Tengen-owned paths that could not be removed.
func CleanupOldInstallDir(oldDir string) ([]string, error) {
	cleaned := strings.TrimRight(strings.TrimSpace(oldDir), `\/`)
	if cleaned == "" {
		return nil, nil
	}
	info, err := os.Stat(cleaned)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	if !info.IsDir() {
		return nil, nil
	}

	var remaining []string
	// Remove Tengen.exe first so the legacy launch entry stops working immediately.
	for _, fileName := range []string{"Tengen.exe", "current.json"} {
		target := filepath.Join(cleaned, fileName)
		if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
			remaining = append(remaining, target)
		}
	}

	versionsDir := filepath.Join(cleaned, "versions")
	if _, statErr := os.Stat(versionsDir); statErr == nil {
		if err := os.RemoveAll(versionsDir); err != nil {
			remaining = append(remaining, versionsDir)
		}
	}

	entries, readErr := os.ReadDir(cleaned)
	if readErr != nil {
		return remaining, readErr
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		if isInnoUninstallerArtifact(entry.Name()) {
			target := filepath.Join(cleaned, entry.Name())
			if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
				remaining = append(remaining, target)
			}
		}
	}

	if len(remaining) == 0 {
		if afterEntries, err := os.ReadDir(cleaned); err == nil && len(afterEntries) == 0 {
			_ = os.Remove(cleaned)
		}
	}
	return remaining, nil
}

// CleanupOldInstallDirWithRetry retries whitelisted cleanup to tolerate brief
// antivirus scans or delayed file handle release after process exit.
func CleanupOldInstallDirWithRetry(oldDir string, attempts int, delay time.Duration) ([]string, error) {
	if attempts <= 0 {
		attempts = 1
	}
	var remaining []string
	var err error
	for attempt := 0; attempt < attempts; attempt++ {
		remaining, err = CleanupOldInstallDir(oldDir)
		if err == nil && len(remaining) == 0 {
			return nil, nil
		}
		if attempt+1 < attempts && delay > 0 {
			time.Sleep(delay)
		}
	}
	return remaining, err
}

// ResolveUpdateStoreRoots returns all candidate Windows background update store
// roots (custom home-pointer store root first, followed by %LOCALAPPDATA%\Tengen)
// mirroring native/windows-launcher/main.go.
func ResolveUpdateStoreRoots(configBaseDir string, localAppData string) []string {
	var roots []string
	addUnique := func(candidate string) {
		cleaned := strings.TrimRight(strings.TrimSpace(candidate), `\/`)
		if cleaned == "" {
			return
		}
		for _, existing := range roots {
			if SameWindowsPath(existing, cleaned) {
				return
			}
		}
		roots = append(roots, cleaned)
	}

	if strings.TrimSpace(configBaseDir) != "" {
		if raw, err := os.ReadFile(filepath.Join(configBaseDir, "Tengen", "home-pointer.json")); err == nil {
			var parsed struct {
				SchemaVersion        int    `json:"schemaVersion"`
				TengenHome           string `json:"tengenHome"`
				UpdateDirsFollowHome *bool  `json:"updateDirsFollowHome"`
				UpdateStoreRoot      string `json:"updateStoreRoot"`
			}
			if json.Unmarshal(raw, &parsed) == nil && parsed.SchemaVersion == 1 {
				if parsed.UpdateDirsFollowHome != nil && !*parsed.UpdateDirsFollowHome {
					if explicit := strings.TrimSpace(parsed.UpdateStoreRoot); explicit != "" {
						addUnique(explicit)
					}
				} else if home := strings.TrimSpace(parsed.TengenHome); home != "" {
					addUnique(filepath.Join(home, "updates", "store"))
				} else if explicit := strings.TrimSpace(parsed.UpdateStoreRoot); explicit != "" {
					addUnique(explicit)
				}
			}
		}
	}

	if trimmedLocal := strings.TrimSpace(localAppData); trimmedLocal != "" {
		addUnique(filepath.Join(trimmedLocal, "Tengen"))
	}
	return roots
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

// ClearUpdateStorePointers deletes background update pointers (current.json)
// under all candidate store roots after a manual install/upgrade/migration so
// the stable launcher starts the newly installed version instead of a stale
// background-updated copy.
func ClearUpdateStorePointers(storeRoots []string) {
	for _, root := range storeRoots {
		cleaned := strings.TrimSpace(root)
		if cleaned == "" {
			continue
		}
		_ = os.Remove(filepath.Join(cleaned, "current.json"))
	}
}

// MapOverallProgress maps extraction (0..12%) and Inno installation (12..98%)
// into a smooth unified percentage.
func MapOverallProgress(innoPercent int) int {
	return MapOverallProgressForMode(innoPercent, false)
}

// MapOverallProgressForMode maps Inno progress into 12..98% for normal/in-place
// installs, or 12..90% during directory migration so 90..98% tracks shortcut
// repair and legacy directory cleanup.
func MapOverallProgressForMode(innoPercent int, migrate bool) int {
	if innoPercent < 0 {
		innoPercent = 0
	}
	if innoPercent > 100 {
		innoPercent = 100
	}
	span := 86
	if migrate {
		span = 78
	}
	return 12 + (innoPercent*span)/100
}
