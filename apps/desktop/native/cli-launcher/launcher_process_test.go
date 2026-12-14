package main

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const fakeElectronEnv = "TENGEN_CLI_LAUNCHER_FAKE_ELECTRON"

// TestMain lets the test binary double as the Electron executable: it prints
// what it received (arguments, run-as-node env, stdin) and exits with the code
// requested on its command line.
func TestMain(m *testing.M) {
	if os.Getenv(fakeElectronEnv) == "1" {
		stdin, _ := io.ReadAll(os.Stdin)
		fmt.Printf("args=%s\n", strings.Join(os.Args[1:], "|"))
		fmt.Printf("ELECTRON_RUN_AS_NODE=%s\n", os.Getenv("ELECTRON_RUN_AS_NODE"))
		fmt.Printf("TENGEN_PACKAGE_DIR=%s\n", os.Getenv("TENGEN_PACKAGE_DIR"))
		fmt.Printf("stdin=%s\n", stdin)
		fmt.Fprintln(os.Stderr, "fake electron stderr")
		for _, arg := range os.Args[1:] {
			if code, ok := strings.CutPrefix(arg, "--exit="); ok {
				var exitCode int
				fmt.Sscanf(code, "%d", &exitCode)
				os.Exit(exitCode)
			}
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type packagedApp struct {
	launcher string
	entry    string
	pkgDir   string
}

func exeName(name string) string {
	if runtime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

func copyExecutable(t *testing.T, from string, to string) {
	t.Helper()
	data, err := os.ReadFile(from)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(to, data, 0o755); err != nil {
		t.Fatal(err)
	}
}

// buildPackagedApp lays out a real install: the compiled launcher under
// cli-app/bin/<tag>, the CLI entry under coding-agent/dist and this test binary
// standing in for the Electron executable.
func buildPackagedApp(t *testing.T) packagedApp {
	t.Helper()
	root := t.TempDir()
	appDir := filepath.Join(root, "Tengen")
	resources := filepath.Join(appDir, "resources")
	if runtime.GOOS == "darwin" {
		resources = filepath.Join(root, "Tengen.app", "Contents", "Resources")
	}
	launcher := filepath.Join(resources, "cli-app", "bin", runtime.GOOS+"-"+runtime.GOARCH, exeName("tengen"))
	if err := os.MkdirAll(filepath.Dir(launcher), 0o755); err != nil {
		t.Fatal(err)
	}
	build := exec.Command("go", "build", "-o", launcher, ".")
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, output)
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	copyExecutable(t, self, electronForResources(runtime.GOOS, resources))
	entry := filepath.Join(resources, "coding-agent", "dist", "tengen-cli.mjs")
	if err := os.MkdirAll(filepath.Dir(entry), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(entry, []byte("// cli"), 0o644); err != nil {
		t.Fatal(err)
	}
	return packagedApp{launcher: launcher, entry: entry, pkgDir: filepath.Join(resources, "coding-agent")}
}

func runLauncher(t *testing.T, launcher string, env []string, stdin string, args ...string) (string, string, int) {
	t.Helper()
	command := exec.Command(launcher, args...)
	command.Env = append(env, fakeElectronEnv+"=1")
	command.Stdin = strings.NewReader(stdin)
	var stdout, stderr bytes.Buffer
	command.Stdout = &stdout
	command.Stderr = &stderr
	err := command.Run()
	code := 0
	var exitError *exec.ExitError
	if errors.As(err, &exitError) {
		code = exitError.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return stdout.String(), stderr.String(), code
}

func baseEnv(t *testing.T) []string {
	home := t.TempDir()
	env := []string{"HOME=" + home, "USERPROFILE=" + home}
	for _, key := range []string{"PATH", "SYSTEMROOT", "TEMP", "TMP"} {
		if value, ok := os.LookupEnv(key); ok {
			env = append(env, key+"="+value)
		}
	}
	return env
}

func TestLauncherRunsTheBundledCliWithElectronAsNode(t *testing.T) {
	app := buildPackagedApp(t)
	stdout, stderr, code := runLauncher(t, app.launcher, baseEnv(t), "piped input", "action", "search", "--exit=3")
	for _, want := range []string{
		"args=" + strings.Join([]string{app.entry, "action", "search", "--exit=3"}, "|"),
		"ELECTRON_RUN_AS_NODE=1",
		"TENGEN_PACKAGE_DIR=" + app.pkgDir,
		"stdin=piped input",
	} {
		if !strings.Contains(stdout, want+"\n") {
			t.Errorf("stdout missing %q:\n%s", want, stdout)
		}
	}
	if !strings.Contains(stderr, "fake electron stderr") {
		t.Errorf("stderr not forwarded: %q", stderr)
	}
	if code != 3 {
		t.Errorf("exit code = %d, want 3", code)
	}
}

func TestDevelopmentLauncherRunsPinnedNodeAndEntry(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	entry := filepath.Join(t.TempDir(), "路径 with spaces", "dev-launcher.mjs")
	launcher := filepath.Join(t.TempDir(), exeName("tengen-dev"))
	flags := "-X main.devNode=" + base64.StdEncoding.EncodeToString([]byte(self)) +
		" -X main.devEntry=" + base64.StdEncoding.EncodeToString([]byte(entry))
	if output, err := exec.Command("go", "build", "-ldflags", flags, "-o", launcher, ".").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, output)
	}
	copyPath := filepath.Join(t.TempDir(), exeName("tengen"))
	copyExecutable(t, launcher, copyPath)
	stdout, stderr, code := runLauncher(t, copyPath, baseEnv(t), "rpc stdin", "--exit=4")
	if code != 4 || !strings.Contains(stdout, "args="+entry+"|--exit=4\n") ||
		!strings.Contains(stdout, "stdin=rpc stdin\n") || !strings.Contains(stdout, "ELECTRON_RUN_AS_NODE=\n") ||
		!strings.Contains(stderr, "fake electron stderr") {
		t.Fatalf("code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
}

func TestCopiedLauncherStillFindsTheInstalledApp(t *testing.T) {
	app := buildPackagedApp(t)
	copied := filepath.Join(t.TempDir(), exeName("tengen"))
	copyExecutable(t, app.launcher, copied)

	stdout, _, code := runLauncher(t, copied, append(baseEnv(t), "TENGEN_CLI_APP_PATH="+app.launcher), "", "--version")
	if code != 0 || !strings.Contains(stdout, "args="+app.entry+"|--version\n") {
		t.Fatalf("code=%d stdout=%s", code, stdout)
	}

	_, stderr, code := runLauncher(t, copied, baseEnv(t), "", "--version")
	if code != 1 || !strings.Contains(stderr, errNotFound.Error()) {
		t.Fatalf("without Desktop paths: code=%d stderr=%q", code, stderr)
	}
}
