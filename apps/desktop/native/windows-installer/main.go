package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

func runExtractedInno(outerExePath string, args []string, hideWindow bool) int {
	tempDir, err := os.MkdirTemp("", "tengen-setup-*")
	if err != nil {
		return 1
	}
	defer os.RemoveAll(tempDir)

	innerPath := filepath.Join(tempDir, "tengen-inno-setup.exe")
	if err := ExtractPayload(outerExePath, innerPath, nil); err != nil {
		return 1
	}

	cmd := exec.Command(innerPath, args...)
	configureChildProcess(cmd, hideWindow)
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return exitErr.ExitCode()
		}
		return 1
	}
	return 0
}

func main() {
	outerExePath, err := os.Executable()
	if err != nil {
		os.Exit(1)
	}

	args := os.Args[1:]
	switch DetectMode(args) {
	case ModeSilentPassthrough:
		forwarded := BuildPassthroughArgs(args, outerExePath)
		os.Exit(runExtractedInno(outerExePath, forwarded, true))

	case ModeClassicInno:
		forwarded := BuildPassthroughArgs(args, outerExePath)
		os.Exit(runExtractedInno(outerExePath, forwarded, false))

	case ModePreviewUI:
		if err := runInstallerUI(outerExePath, true); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)

	default:
		if err := runInstallerUI(outerExePath, false); err != nil {
			if errors.Is(err, errWebViewUnavailable) {
				// Graceful degradation: when Edge WebView2 Runtime is missing
				// on an older Windows 10 host, fall back to the embedded Inno
				// Setup interactive wizard instead of blocking installation.
				forwarded := BuildPassthroughArgs(args, outerExePath)
				os.Exit(runExtractedInno(outerExePath, forwarded, false))
			}
			// Show a native alert on fatal bootstrap errors when interactive.
			showFatalError(strings.TrimSpace(err.Error()))
			os.Exit(1)
		}
		os.Exit(0)
	}
}
