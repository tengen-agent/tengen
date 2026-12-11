package main

import (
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
}
