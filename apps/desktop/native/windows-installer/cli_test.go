package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestDetectMode(t *testing.T) {
	cases := []struct {
		name string
		args []string
		want ExecutionMode
	}{
		{"interactive default", nil, ModeWebViewUI},
		{"background update", []string{"/VERYSILENT", "/TENGENUPDATE=true", `/TENGENSTOREROOT=C:\Users\a\AppData\Local\Tengen`}, ModeSilentPassthrough},
		{"background update only", []string{"/TENGENUPDATE=true"}, ModeSilentPassthrough},
		{"silent install", []string{"/VERYSILENT", `/DIR=D:\Tengen`}, ModeSilentPassthrough},
		{"semi silent", []string{"/SILENT"}, ModeSilentPassthrough},
		{"classic fallback flag", []string{"--classic"}, ModeClassicInno},
		{"preview flag", []string{"--preview"}, ModePreviewUI},
		{"non-update explicit false", []string{"/TENGENUPDATE=false"}, ModeWebViewUI},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := DetectMode(tc.args); got != tc.want {
				t.Fatalf("DetectMode(%v) = %v, want %v", tc.args, got, tc.want)
			}
		})
	}
}

func TestBuildPassthroughArgs(t *testing.T) {
	outer := `C:\Downloads\Tengen-0.1.1-win-x64.exe`

	bgArgs := []string{"/VERYSILENT", "/TENGENUPDATE=true", `/TENGENSTOREROOT=C:\Local\Tengen`}
	if got := BuildPassthroughArgs(bgArgs, outer); !reflect.DeepEqual(got, bgArgs) {
		t.Fatalf("background update should not append /TENGENOUTEREXE: got %v", got)
	}

	silentInstall := []string{"/VERYSILENT", `/DIR=D:\Apps\Tengen`}
	wantSilent := []string{"/VERYSILENT", `/DIR=D:\Apps\Tengen`, "/TENGENOUTEREXE=" + outer}
	if got := BuildPassthroughArgs(silentInstall, outer); !reflect.DeepEqual(got, wantSilent) {
		t.Fatalf("silent install args mismatch:\ngot:  %v\nwant: %v", got, wantSilent)
	}

	classic := BuildPassthroughArgs([]string{"--classic", "/LANG=english"}, outer)
	wantClassic := []string{"/LANG=english", "/TENGENOUTEREXE=" + outer}
	if !reflect.DeepEqual(classic, wantClassic) {
		t.Fatalf("classic args mismatch:\ngot:  %v\nwant: %v", classic, wantClassic)
	}
}

func TestBuildWebViewInstallArgs(t *testing.T) {
	args := BuildWebViewInstallArgs(InstallOptions{
		InstallDir:        `D:\Programs\Tengen`,
		CreateDesktopIcon: true,
		ProgressFilePath:  `C:\Temp\progress`,
		LogFilePath:       `C:\Temp\install.log`,
		OuterExePath:      `C:\Downloads\Tengen-0.1.1-win-x64.exe`,
	})
	joined := strings.Join(args, " ")
	for _, required := range []string{
		"/VERYSILENT",
		`/DIR=D:\Programs\Tengen`,
		"/MERGETASKS=desktopicon",
		`/TENGENPROGRESS=C:\Temp\progress`,
		`/TENGENOUTEREXE=C:\Downloads\Tengen-0.1.1-win-x64.exe`,
		`/LOG=C:\Temp\install.log`,
	} {
		if !strings.Contains(joined, required) {
			t.Fatalf("expected %q in args: %v", required, args)
		}
	}

	noIconArgs := BuildWebViewInstallArgs(InstallOptions{
		InstallDir:        `D:\Programs\Tengen`,
		CreateDesktopIcon: false,
	})
	if !strings.Contains(strings.Join(noIconArgs, " "), "/MERGETASKS=!desktopicon") {
		t.Fatalf("expected desktopicon task to be explicitly deselected: %v", noIconArgs)
	}
}

func TestParseProgressFile(t *testing.T) {
	if pct, ok := ParseProgressFile("50,100\n"); !ok || pct != 50 {
		t.Fatalf("got (%d, %v), want (50, true)", pct, ok)
	}
	if pct, ok := ParseProgressFile("120,100"); !ok || pct != 100 {
		t.Fatalf("got (%d, %v), want (100, true)", pct, ok)
	}
	if _, ok := ParseProgressFile("0,0"); ok {
		t.Fatalf("expected zero max to be rejected")
	}
	if _, ok := ParseProgressFile("invalid"); ok {
		t.Fatalf("expected invalid format to be rejected")
	}
}

func TestNormalizePickedDirAndValidate(t *testing.T) {
	if got := NormalizePickedDir(`D:\Apps`); got != `D:\Apps\Tengen` {
		t.Fatalf("got %q, want D:\\Apps\\Tengen", got)
	}
	if got := NormalizePickedDir(`D:\Apps\Tengen\`); got != `D:\Apps\Tengen` {
		t.Fatalf("got %q, want D:\\Apps\\Tengen", got)
	}
	if got := NormalizePickedDir(`D:\`); got != `D:\Tengen` {
		t.Fatalf("got %q, want D:\\Tengen", got)
	}

	if err := ValidateWindowsInstallDir(`C:\Users\alice\AppData\Local\Programs\Tengen`); err != nil {
		t.Fatalf("expected valid path, got %v", err)
	}
	for _, invalid := range []string{"", `C:\`, "relative/path", `D:\Apps\Bad*Name`} {
		if err := ValidateWindowsInstallDir(invalid); err == nil {
			t.Fatalf("expected error for invalid path %q", invalid)
		}
	}
}

func TestNormalizeAndValidateDataDirAndBootstrapPointer(t *testing.T) {
	if got := NormalizePickedDataDir(`D:\`); got != `D:\TengenData` {
		t.Fatalf("got %q, want D:\\TengenData", got)
	}
	if got := NormalizePickedDataDir(`D:\Data`); got != `D:\Data\TengenData` {
		t.Fatalf("got %q, want D:\\Data\\TengenData", got)
	}
	if got := NormalizePickedDataDir(`D:\Data\.tengen`); got != `D:\Data\.tengen` {
		t.Fatalf("got %q, want D:\\Data\\.tengen", got)
	}

	if err := ValidateWindowsDataDir(`D:\TengenData`, `D:\Programs\Tengen`); err != nil {
		t.Fatalf("expected disjoint data dir to be valid, got %v", err)
	}
	for _, overlap := range []string{`D:\Programs\Tengen`, `D:\Programs\Tengen\data`, `D:\Programs`} {
		if err := ValidateWindowsDataDir(overlap, `D:\Programs\Tengen`); err == nil {
			t.Fatalf("expected overlap error for %q", overlap)
		}
	}

	args := BuildWebViewInstallArgs(InstallOptions{
		InstallDir:     `D:\Programs\Tengen`,
		DataDir:        `D:\TengenData`,
		UpdateCacheDir: `D:\TengenData\updates\cache\tengen-updater`,
	})
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, `/TENGENDATADIR=D:\TengenData`) {
		t.Fatalf("missing /TENGENDATADIR in %v", args)
	}
	if !strings.Contains(joined, `/TENGENUPDATECACHEDIR=D:\TengenData\updates\cache\tengen-updater`) {
		t.Fatalf("missing /TENGENUPDATECACHEDIR in %v", args)
	}

	cfgBase := t.TempDir()
	dataDir := filepath.Join(t.TempDir(), "TengenData")
	if err := WriteBootstrapPointer(cfgBase, dataDir); err != nil {
		t.Fatalf("WriteBootstrapPointer failed: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(cfgBase, "Tengen", "home-pointer.json"))
	if err != nil {
		t.Fatal(err)
	}
	var parsed bootstrapPointerFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.SchemaVersion != 1 || parsed.TengenHome != dataDir || !parsed.UpdateDirsFollowHome {
		t.Fatalf("unexpected pointer content: %#v", parsed)
	}
}

func TestRenderInstallerHTML_InlinesIcon(t *testing.T) {
	html, err := renderInstallerHTML()
	if err != nil {
		t.Fatalf("renderInstallerHTML failed: %v", err)
	}
	if strings.Contains(html, "__TENGEN_ICON_DATA_URI__") {
		t.Fatalf("icon placeholder was not substituted")
	}
	if !strings.Contains(html, "data:image/png;base64,") {
		t.Fatalf("expected inlined PNG data URI")
	}
	for _, id := range []string{`id="migrateCheckbox"`, `id="forceCloseModal"`, `id="doneWarning"`} {
		if !strings.Contains(html, id) {
			t.Fatalf("expected installer HTML to contain %s", id)
		}
	}
}

func TestValidateWindowsMigrateDir(t *testing.T) {
	oldDir := `D:\Coding\Agent\Tengen`
	dataDir := `D:\Coding\Agent\.tengen`

	if err := ValidateWindowsMigrateDir(`E:\Apps\Tengen`, oldDir, dataDir); err != nil {
		t.Fatalf("expected valid disjoint target, got %v", err)
	}

	cases := []struct {
		name    string
		target  string
		wantSub string
	}{
		{"identical path", `D:\Coding\Agent\Tengen`, "must be different"},
		{"case and trailing slash identical", `d:/coding/agent/tengen\`, "must be different"},
		{"child of old dir", `D:\Coding\Agent\Tengen\New`, "cannot overlap with current"},
		{"parent of old dir", `D:\Coding\Agent`, "cannot overlap with current"},
		{"same as data dir", `D:\Coding\Agent\.tengen`, "data directory cannot overlap"},
		{"inside data dir", `D:\Coding\Agent\.tengen\app`, "data directory cannot overlap"},
		{"drive root", `E:\`, "drive root"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateWindowsMigrateDir(tc.target, oldDir, dataDir)
			if err == nil {
				t.Fatalf("expected error containing %q for %q, got nil", tc.wantSub, tc.target)
			}
			if !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("got error %q, want substring %q", err.Error(), tc.wantSub)
			}
		})
	}
}

func TestIsTengenExecutableUnderDirAndStore(t *testing.T) {
	installDir := `D:\Coding\Agent\Tengen`
	if !IsTengenExecutableUnderDir(`d:\coding\agent\tengen\Tengen.exe`, installDir) {
		t.Fatalf("expected stable launcher under install dir to match")
	}
	if !IsTengenExecutableUnderDir(`D:\Coding\Agent\Tengen\versions\0.1.2\Tengen.exe`, installDir) {
		t.Fatalf("expected versioned executable under install dir to match")
	}
	for _, nonMatch := range []string{
		`D:\Coding\Agent\Tengen2\Tengen.exe`,
		`D:\Coding\Agent\Tengen\Other.exe`,
		`D:\Coding\Agent\Tengen\versions\0.1.2\nested\Tengen.exe`,
		`C:\Windows\notepad.exe`,
	} {
		if IsTengenExecutableUnderDir(nonMatch, installDir) {
			t.Fatalf("did not expect %q to match %q", nonMatch, installDir)
		}
	}

	storeRoot := `D:\TengenData\updates\store`
	if !IsVersionedTengenExecutableUnderStore(`D:\TengenData\updates\store\versions\0.2.0\Tengen.exe`, storeRoot) {
		t.Fatalf("expected versioned store executable to match")
	}
	if IsVersionedTengenExecutableUnderStore(`D:\TengenData\updates\store\Tengen.exe`, storeRoot) {
		t.Fatalf("root store exe should not match versioned store pattern")
	}
}

func TestIsInstalledDirValid(t *testing.T) {
	if IsInstalledDirValid(filepath.Join(t.TempDir(), "missing")) {
		t.Fatalf("missing directory must not be treated as valid installation")
	}

	emptyDir := t.TempDir()
	if IsInstalledDirValid(emptyDir) {
		t.Fatalf("empty directory must not be treated as valid installation")
	}

	unrelatedDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(unrelatedDir, "readme.txt"), []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if IsInstalledDirValid(unrelatedDir) {
		t.Fatalf("directory with only unrelated files must not be treated as valid installation")
	}

	withExe := t.TempDir()
	if err := os.WriteFile(filepath.Join(withExe, "Tengen.exe"), []byte("bin"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !IsInstalledDirValid(withExe) {
		t.Fatalf("directory with Tengen.exe should be valid")
	}

	withUnins := t.TempDir()
	if err := os.WriteFile(filepath.Join(withUnins, "unins000.exe"), []byte("bin"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !IsInstalledDirValid(withUnins) {
		t.Fatalf("directory with unins000.exe should be valid")
	}
}

func TestCleanupOldInstallDir_WhitelistedAndPreservesUserFiles(t *testing.T) {
	// Case 1: clean install folder should be completely removed along with its root.
	cleanDir := filepath.Join(t.TempDir(), "Tengen")
	versionDir := filepath.Join(cleanDir, "versions", "0.1.1")
	if err := os.MkdirAll(versionDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{
		"Tengen.exe",
		"current.json",
		"unins000.exe",
		"unins000.dat",
		"unins000.msg",
		filepath.Join("versions", "0.1.1", "Tengen.exe"),
	} {
		if err := os.WriteFile(filepath.Join(cleanDir, rel), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	remaining, err := CleanupOldInstallDir(cleanDir)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected clean removal, got remaining=%v err=%v", remaining, err)
	}
	if _, statErr := os.Stat(cleanDir); !os.IsNotExist(statErr) {
		t.Fatalf("expected empty oldDir to be removed, statErr=%v", statErr)
	}

	// Case 2: folder with user files must keep unrelated content untouched.
	mixedDir := filepath.Join(t.TempDir(), "TengenMixed")
	if err := os.MkdirAll(filepath.Join(mixedDir, "versions", "0.1.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(mixedDir, "user-scripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, rel := range []string{
		"Tengen.exe",
		"current.json",
		"unins000.exe",
		filepath.Join("versions", "0.1.1", "Tengen.exe"),
		"notes.txt",
		filepath.Join("user-scripts", "custom.ps1"),
	} {
		if err := os.WriteFile(filepath.Join(mixedDir, rel), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	remaining, err = CleanupOldInstallDir(mixedDir)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected clean whitelisted removal, got remaining=%v err=%v", remaining, err)
	}
	for _, removed := range []string{"Tengen.exe", "current.json", "unins000.exe", "versions"} {
		if _, statErr := os.Stat(filepath.Join(mixedDir, removed)); !os.IsNotExist(statErr) {
			t.Fatalf("expected %s to be deleted", removed)
		}
	}
	for _, preserved := range []string{"notes.txt", filepath.Join("user-scripts", "custom.ps1")} {
		if _, statErr := os.Stat(filepath.Join(mixedDir, preserved)); statErr != nil {
			t.Fatalf("expected user file %s to be preserved, got %v", preserved, statErr)
		}
	}
}

func TestResolveUpdateStoreRootsAndClearPointers(t *testing.T) {
	cfgBase := t.TempDir()
	dataDir := filepath.Join(t.TempDir(), "TengenData")
	localAppData := filepath.Join(t.TempDir(), "LocalAppData")
	if err := WriteBootstrapPointer(cfgBase, dataDir); err != nil {
		t.Fatal(err)
	}

	roots := ResolveUpdateStoreRoots(cfgBase, localAppData)
	wantCustom := filepath.Join(dataDir, "updates", "store")
	wantLocal := filepath.Join(localAppData, "Tengen")
	if len(roots) != 2 || !SameWindowsPath(roots[0], wantCustom) || !SameWindowsPath(roots[1], wantLocal) {
		t.Fatalf("unexpected store roots: %v", roots)
	}

	for _, root := range roots {
		if err := os.MkdirAll(root, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "current.json"), []byte(`{"version":"0.1.1"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	ClearUpdateStorePointers(roots)
	for _, root := range roots {
		if _, err := os.Stat(filepath.Join(root, "current.json")); !os.IsNotExist(err) {
			t.Fatalf("expected current.json under %s to be removed", root)
		}
	}
}

func TestMapOverallProgressForMode(t *testing.T) {
	if got := MapOverallProgressForMode(100, false); got != 98 {
		t.Fatalf("in-place 100%% = %d, want 98", got)
	}
	if got := MapOverallProgressForMode(100, true); got != 90 {
		t.Fatalf("migrate 100%% = %d, want 90", got)
	}
}
