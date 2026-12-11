package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type fakeMachine struct {
	files      map[string]string
	env        map[string]string
	home       string
	userConfig string
}

func (m fakeMachine) host(goos string, self string) host {
	return host{
		goos:   goos,
		self:   self,
		getenv: func(key string) string { return m.env[key] },
		homeDir: func() (string, error) {
			if m.home == "" {
				return "", errors.New("no home")
			}
			return m.home, nil
		},
		userConfigDir: func() (string, error) {
			if m.userConfig == "" {
				return "", errors.New("no user config")
			}
			return m.userConfig, nil
		},
		isFile: func(path string) bool {
			_, ok := m.files[filepath.Clean(path)]
			return ok
		},
		readFile: func(path string) ([]byte, error) {
			content, ok := m.files[filepath.Clean(path)]
			if !ok {
				return nil, os.ErrNotExist
			}
			return []byte(content), nil
		},
	}
}

func p(parts ...string) string { return filepath.Join(parts...) }

func windowsInstall(root string) map[string]string {
	resources := p(root, "versions", "0.6.53", "resources")
	return map[string]string{
		p(resources, "cli-app", "bin", "win32-x64", "tengen.exe"): "",
		p(resources, "coding-agent", "dist", "tengen-cli.mjs"):    "",
		p(root, "versions", "0.6.53", "Tengen.exe"):               "",
		p(root, "Tengen.exe"):                                     "stable launcher, not Electron",
	}
}

func TestResolvesThePackagedLayoutFromTheLauncherItself(t *testing.T) {
	root := p("C:", "Program Files", "Tengen")
	machine := fakeMachine{files: windowsInstall(root)}
	resources := p(root, "versions", "0.6.53", "resources")
	plan, err := resolveLaunchPlan(machine.host("windows", p(resources, "cli-app", "bin", "win32-x64", "tengen.exe")))
	if err != nil {
		t.Fatal(err)
	}
	want := launchPlan{
		electron:   p(root, "versions", "0.6.53", "Tengen.exe"),
		entry:      p(resources, "coding-agent", "dist", "tengen-cli.mjs"),
		packageDir: p(resources, "coding-agent"),
	}
	if plan != want {
		t.Fatalf("plan = %#v, want %#v", plan, want)
	}
}

func TestDerivesTheElectronExecutablePerPlatform(t *testing.T) {
	cases := map[string]struct{ resources, electron string }{
		"darwin":  {p("/Applications", "Tengen.app", "Contents", "Resources"), p("/Applications", "Tengen.app", "Contents", "MacOS", "Tengen")},
		"linux":   {p("/opt", "Tengen", "resources"), p("/opt", "Tengen", "Tengen")},
		"windows": {p("C:", "Tengen", "resources"), p("C:", "Tengen", "Tengen.exe")},
	}
	for goos, layout := range cases {
		if got := electronForResources(goos, layout.resources); got != layout.electron {
			t.Errorf("%s: electron = %s, want %s", goos, got, layout.electron)
		}
	}
}

func TestCopiedLauncherFollowsTheOriginalAdvertisedByDesktop(t *testing.T) {
	root := p("C:", "Tengen")
	original := p(root, "versions", "0.6.53", "resources", "cli-app", "bin", "win32-x64", "tengen.exe")
	copied := p("C:", "Users", "me", ".tengen", "agent", "bin", "tengen.exe")

	viaEnv := fakeMachine{files: windowsInstall(root), env: map[string]string{"TENGEN_CLI_APP_PATH": original}}
	plan, err := resolveLaunchPlan(viaEnv.host("windows", copied))
	if err != nil || plan.electron != p(root, "versions", "0.6.53", "Tengen.exe") {
		t.Fatalf("env fallback: plan=%#v err=%v", plan, err)
	}

	// A user terminal has no Desktop environment: read the paths Desktop persisted.
	files := windowsInstall(root)
	files[p("C:", "Users", "me", ".tengen", "desktop-config.json")] = `{"tengenCliAppPath":` + jsonString(original) + `}`
	viaConfig := fakeMachine{files: files, home: p("C:", "Users", "me")}
	plan, err = resolveLaunchPlan(viaConfig.host("windows", copied))
	if err != nil || plan.entry != p(root, "versions", "0.6.53", "resources", "coding-agent", "dist", "tengen-cli.mjs") {
		t.Fatalf("config fallback: plan=%#v err=%v", plan, err)
	}
}

func TestHonoursTengenHomeAndConfigDirOverrides(t *testing.T) {
	root := p("/opt", "Tengen")
	original := p(root, "resources", "cli-app", "bin", "linux-x64", "tengen")
	files := map[string]string{
		p(root, "resources", "coding-agent", "dist", "tengen-cli.mjs"): "",
		p(root, "Tengen"): "",
		p("/data", "tengen", "desktop-config.json"):            `{"tengenCliAppPath":` + jsonString(original) + `}`,
		p("/home", "me", ".tengen-dev", "desktop-config.json"): `{"tengenCliAppPath":` + jsonString(original) + `}`,
	}
	for name, env := range map[string]map[string]string{
		"TENGEN_HOME":       {"TENGEN_HOME": p("/data", "tengen")},
		"TENGEN_CONFIG_DIR": {"TENGEN_CONFIG_DIR": ".tengen-dev"},
	} {
		machine := fakeMachine{files: files, env: env, home: p("/home", "me")}
		if _, err := resolveLaunchPlan(machine.host("linux", p("/tmp", "sandbox-bin", "tengen"))); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}

	// Bootstrap pointer is honoured when neither TENGEN_HOME nor TENGEN_CONFIG_DIR is set.
	pointerFiles := map[string]string{
		p(root, "resources", "coding-agent", "dist", "tengen-cli.mjs"):  "",
		p(root, "Tengen"):                                               "",
		p("/cfg", "Tengen", "home-pointer.json"):                        `{"schemaVersion":1,"tengenHome":` + jsonString(p("/data", "tengen")) + `}`,
		p("/data", "tengen", "desktop-config.json"):                     `{"tengenCliAppPath":` + jsonString(original) + `}`,
	}
	pointerMachine := fakeMachine{files: pointerFiles, home: p("/home", "me"), userConfig: p("/cfg")}
	if _, err := resolveLaunchPlan(pointerMachine.host("linux", p("/tmp", "sandbox-bin", "tengen"))); err != nil {
		t.Errorf("home-pointer.json: %v", err)
	}

	// TENGEN_CONFIG_DIR intentionally bypasses home-pointer.json for dev/E2E isolation.
	devFiles := map[string]string{
		p(root, "resources", "coding-agent", "dist", "tengen-cli.mjs"):  "",
		p(root, "Tengen"):                                               "",
		p("/cfg", "Tengen", "home-pointer.json"):                        `{"schemaVersion":1,"tengenHome":` + jsonString(p("/data", "tengen")) + `}`,
		p("/home", "me", ".tengen-dev", "desktop-config.json"):          `{"tengenCliAppPath":` + jsonString(original) + `}`,
	}
	devMachine := fakeMachine{
		files:      devFiles,
		env:        map[string]string{"TENGEN_CONFIG_DIR": ".tengen-dev"},
		home:       p("/home", "me"),
		userConfig: p("/cfg"),
	}
	if _, err := resolveLaunchPlan(devMachine.host("linux", p("/tmp", "sandbox-bin", "tengen"))); err != nil {
		t.Errorf("TENGEN_CONFIG_DIR bypass: %v", err)
	}
}

func TestFallsBackToTheAdvertisedElectronWhenTheLayoutLacksIt(t *testing.T) {
	resources := p("/tmp", ".mount_tengen", "resources")
	files := map[string]string{
		p(resources, "coding-agent", "dist", "tengen-cli.mjs"): "",
		p("/opt", "Tengen", "Tengen"):                           "",
	}
	machine := fakeMachine{files: files, env: map[string]string{"TENGEN_DESKTOP_EXE": p("/opt", "Tengen", "Tengen")}}
	plan, err := resolveLaunchPlan(machine.host("linux", p(resources, "cli-app", "bin", "linux-x64", "tengen")))
	if err != nil || plan.electron != p("/opt", "Tengen", "Tengen") {
		t.Fatalf("plan=%#v err=%v", plan, err)
	}
}

func TestReportsAMissingAppInsteadOfGuessing(t *testing.T) {
	machine := fakeMachine{files: map[string]string{}, home: p("/home", "me")}
	_, err := resolveLaunchPlan(machine.host("linux", p("/usr", "local", "bin", "tengen")))
	if !errors.Is(err, errNotFound) {
		t.Fatalf("err = %v, want errNotFound", err)
	}
}

func TestChildEnvironmentRunsElectronAsNode(t *testing.T) {
	plan := launchPlan{packageDir: p("/opt", "Tengen", "resources", "coding-agent")}
	env := childEnvironment([]string{"PATH=/bin", "ELECTRON_RUN_AS_NODE=", "TERM=xterm"}, plan)
	want := []string{"PATH=/bin", "TERM=xterm", "ELECTRON_RUN_AS_NODE=1", "TENGEN_PACKAGE_DIR=" + plan.packageDir}
	if !slices.Equal(env, want) {
		t.Fatalf("env = %q, want %q", env, want)
	}

	explicit := childEnvironment([]string{"TENGEN_PACKAGE_DIR=/custom"}, plan)
	if !slices.Equal(explicit, []string{"TENGEN_PACKAGE_DIR=/custom", "ELECTRON_RUN_AS_NODE=1"}) {
		t.Fatalf("explicit package dir overridden: %q", explicit)
	}
}

func jsonString(value string) string {
	return `"` + strings.ReplaceAll(value, `\`, `\\`) + `"`
}
