package server

import (
	"encoding/base64"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"tengen-ssh-helper/internal/protocol"
)

func conditionalWrite(t *testing.T, path string) writeFileParams {
	t.Helper()
	read, e := fsReadFile(readFileParams{Path: path, Length: -1})
	if e != nil {
		t.Fatal(e)
	}
	return writeFileParams{
		Path:             path,
		Data:             base64.StdEncoding.EncodeToString([]byte("mine")),
		ExpectedRevision: read.(readFileResult).Revision,
	}
}

func TestConditionalWriteRequiresExistingRegularFile(t *testing.T) {
	for _, change := range []string{"deleted", "directory"} {
		t.Run(change, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "target")
			if err := os.WriteFile(path, []byte("before"), 0o644); err != nil {
				t.Fatal(err)
			}
			p := conditionalWrite(t, path)
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if change == "directory" {
				if err := os.Mkdir(path, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			if _, e := fsWriteFile(p); e == nil || e.Code != protocol.CodeConflict {
				t.Fatalf("want ECONFLICT, got %v", e)
			}
			info, err := os.Stat(path)
			if change == "directory" && (err != nil || !info.IsDir()) || change == "deleted" && !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("unexpected target after conflict: %v, %v", info, err)
			}
		})
	}
}

func TestConditionalWriteRechecksStagedTarget(t *testing.T) {
	for _, change := range []string{"deleted", "directory", "replaced", "modified", "redirected"} {
		t.Run(change, func(t *testing.T) {
			dir := t.TempDir()
			target, link := filepath.Join(dir, "target"), filepath.Join(dir, "link")
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			must(os.WriteFile(target, []byte("before"), 0o644))
			must(os.Symlink(target, link))
			original, err := os.Stat(target)
			must(err)
			write, e := stageFileWrite(conditionalWrite(t, link), []byte("mine"))
			if e != nil {
				t.Fatal(e)
			}
			want := "before"
			switch change {
			case "deleted", "directory":
				must(os.Remove(target))
				if change == "directory" {
					must(os.Mkdir(target, 0o755))
				}
			case "replaced":
				must(os.Rename(target, filepath.Join(dir, "original")))
				must(os.WriteFile(target, []byte(want), 0o644))
			case "modified":
				want = "theirs"
				must(os.WriteFile(target, []byte(want), 0o644))
			case "redirected":
				// Same bytes and file identity, but the link now resolves to a different path.
				alias := filepath.Join(dir, "alias")
				must(os.Link(target, alias))
				must(os.Remove(link))
				must(os.Symlink(alias, link))
			}
			if change == "modified" || change == "replaced" {
				// Metadata alone must not be enough to accept a new file or new bytes.
				must(os.Chtimes(target, original.ModTime(), original.ModTime()))
			}
			if e := write.publish(); e == nil || e.Code != protocol.CodeConflict {
				t.Fatalf("want ECONFLICT, got %v", e)
			}
			if _, err := os.Lstat(write.tempPath); !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("staging file not cleaned up: %v", err)
			}
			switch change {
			case "deleted":
				if _, err := os.Lstat(target); !errors.Is(err, fs.ErrNotExist) {
					t.Fatalf("target recreated: %v", err)
				}
			case "directory":
				if info, err := os.Lstat(target); err != nil || !info.IsDir() {
					t.Fatalf("directory replaced: %v, %v", info, err)
				}
			default:
				data, err := os.ReadFile(target)
				must(err)
				if string(data) != want {
					t.Fatalf("concurrent change overwritten: %q", data)
				}
			}
		})
	}
}

func TestUnconditionalWriteCanCreateAndReplace(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "file")
	for _, value := range []string{"first", "second"} {
		p := writeFileParams{Path: path, CreateParents: true, Data: base64.StdEncoding.EncodeToString([]byte(value))}
		if _, e := fsWriteFile(p); e != nil {
			t.Fatal(e)
		}
		if data, err := os.ReadFile(path); err != nil || string(data) != value {
			t.Fatalf("unexpected content: %q, %v", data, err)
		}
	}
}

func TestConditionalWritePreservesLinkAndPermissions(t *testing.T) {
	dir := t.TempDir()
	target, link := filepath.Join(dir, "target"), filepath.Join(dir, "link")
	if err := os.WriteFile(target, []byte("before"), 0o751); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	p := conditionalWrite(t, link)
	if _, e := fsWriteFile(p); e != nil {
		t.Fatal(e)
	}
	if dest, err := os.Readlink(link); err != nil || dest != target {
		t.Fatalf("unexpected link: %q, %v", dest, err)
	}
	if after, err := os.Stat(target); err != nil || after.Mode().Perm() != before.Mode().Perm() {
		t.Fatalf("permissions changed: %v, %v", after, err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "mine" {
		t.Fatalf("target not updated: %q, %v", data, err)
	}
	if _, e := fsWriteFile(p); e == nil || e.Code != protocol.CodeConflict {
		t.Fatalf("stale revision: want ECONFLICT, got %v", e)
	}
}
