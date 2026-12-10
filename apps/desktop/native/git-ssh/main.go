package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

func main() {
	node := os.Getenv("TENGEN_GIT_SSH_NODE")
	entry := os.Getenv("TENGEN_GIT_SSH_ENTRY")
	if !filepath.IsAbs(node) || !filepath.IsAbs(entry) {
		os.Exit(1)
	}
	cmd := exec.Command(node, append([]string{entry}, os.Args[1:]...)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	for _, value := range os.Environ() {
		key, _, _ := strings.Cut(value, "=")
		if !strings.EqualFold(key, "NODE_OPTIONS") && !strings.EqualFold(key, "ELECTRON_RUN_AS_NODE") && !strings.EqualFold(key, "TENGEN_GIT_SSH_PARENT_PID") && !strings.EqualFold(key, "TENGEN_GIT_SSH_FORK_PARENT_PID") {
			cmd.Env = append(cmd.Env, value)
		}
	}
	parent := os.Getppid()
	cmd.Env = append(cmd.Env, "ELECTRON_RUN_AS_NODE=1", "TENGEN_GIT_SSH_PARENT_PID="+strconv.Itoa(parent))
	if os.Getenv("TENGEN_GIT_SSH_MODE") == "askpass" {
		cmd.Env = append(cmd.Env, "TENGEN_GIT_SSH_FORK_PARENT_PID="+strconv.Itoa(forkParent(parent)))
	}
	configure(cmd)
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() > 0 {
			os.Exit(exit.ExitCode())
		}
		os.Exit(1)
	}
}
