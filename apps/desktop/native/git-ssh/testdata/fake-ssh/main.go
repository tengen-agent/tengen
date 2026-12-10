package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
)

func main() {
	if os.Getenv("TENGEN_GIT_SSH_TEST_AGENT") == "" {
		const expected = "fixture passphrase"
		prompt := fmt.Sprintf("Enter passphrase for key '%s': ", os.Getenv("TENGEN_GIT_SSH_TEST_KEY"))
		accepted := false
		for range 3 {
			answer, err := exec.Command(os.Getenv("SSH_ASKPASS"), prompt).Output()
			if err != nil {
				break
			}
			if strings.TrimRight(string(answer), "\r\n") == expected {
				accepted = true
				break
			}
		}
		if !accepted {
			fmt.Fprintln(os.Stderr, "fixture SSH authentication failed")
			os.Exit(1)
		}
	}
	transport := "upload-pack"
	if strings.HasPrefix(os.Args[len(os.Args)-1], "git-receive-pack ") {
		transport = "receive-pack"
	}
	cmd := exec.Command(os.Getenv("TENGEN_GIT_SSH_TEST_GIT"), transport, os.Getenv("TENGEN_GIT_SSH_TEST_REMOTE"))
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	if err := cmd.Run(); err != nil {
		fmt.Fprintln(os.Stderr, "fixture Git transport failed")
		os.Exit(1)
	}
}
