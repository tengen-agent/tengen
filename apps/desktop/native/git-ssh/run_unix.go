//go:build !windows

package main

import "os/exec"

func configure(_ *exec.Cmd) {}

func forkParent(_ int) int { return 0 }
