//go:build !windows

package main

import (
	"errors"
	"os/exec"
)

var errWebViewUnavailable = errors.New("WebView2 installer UI is only supported on Windows")

func configureChildProcess(_ *exec.Cmd, _ bool) {}

func runInstallerUI(_ string, _ bool) error {
	return errWebViewUnavailable
}

func showFatalError(_ string) {}
