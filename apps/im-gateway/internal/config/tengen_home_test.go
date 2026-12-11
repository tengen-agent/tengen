package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveTengenHomePriority(t *testing.T) {
	bootstrapDir := t.TempDir()
	pointerHome := filepath.Join(t.TempDir(), "pointer-home")
	envHome := filepath.Join(t.TempDir(), "env-home")

	pointerJSON := `{"schemaVersion":1,"tengenHome":` + `"` + filepath.ToSlash(pointerHome) + `"` + `}`
	if err := os.WriteFile(filepath.Join(bootstrapDir, bootstrapPointerFileName), []byte(pointerJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	t.Setenv("TENGEN_BOOTSTRAP_CONFIG_DIR", bootstrapDir)

	// 1. home-pointer.json takes effect when TENGEN_HOME / TENGEN_CONFIG_DIR are unset.
	t.Setenv("TENGEN_HOME", "")
	t.Setenv("TENGEN_CONFIG_DIR", "")
	got, err := resolveTengenHome()
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(got) != filepath.Clean(pointerHome) {
		t.Fatalf("pointer: got %s, want %s", got, pointerHome)
	}

	// 2. TENGEN_CONFIG_DIR bypasses home-pointer.json.
	t.Setenv("TENGEN_CONFIG_DIR", ".tengen-dev")
	homeDir, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	got, err = resolveTengenHome()
	if err != nil {
		t.Fatal(err)
	}
	wantDev := filepath.Join(homeDir, ".tengen-dev")
	if filepath.Clean(got) != filepath.Clean(wantDev) {
		t.Fatalf("config dir override: got %s, want %s", got, wantDev)
	}

	// 3. TENGEN_HOME wins over everything.
	t.Setenv("TENGEN_HOME", envHome)
	got, err = resolveTengenHome()
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Clean(got) != filepath.Clean(envHome) {
		t.Fatalf("env home override: got %s, want %s", got, envHome)
	}
}
