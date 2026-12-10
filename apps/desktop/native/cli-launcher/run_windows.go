//go:build windows

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
)

// run starts Electron with this console's standard handles and mirrors its
// exit code. Windows has no exec(); Ctrl+C reaches every process attached to
// the console, so the launcher ignores it and lets the CLI decide how to exit.
func run(electron string, args []string, env []string) int {
	signal.Ignore(os.Interrupt)
	command := exec.Command(electron, args...)
	command.Env = env
	command.Stdin = os.Stdin
	command.Stdout = os.Stdout
	command.Stderr = os.Stderr
	err := command.Run()
	if err == nil {
		return 0
	}
	var exitError *exec.ExitError
	if errors.As(err, &exitError) {
		return exitError.ExitCode()
	}
	fmt.Fprintln(os.Stderr, "tengen:", err)
	return 1
}
