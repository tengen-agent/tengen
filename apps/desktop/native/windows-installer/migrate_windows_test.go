//go:build windows

package main

import (
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func createTestShortcutSTA(t *testing.T, lnkPath, targetExe, workDir string) {
	t.Helper()
	link, err := createShellLinkCOM()
	if err != nil {
		t.Fatalf("createShellLinkCOM: %v", err)
	}
	defer comRelease(link)

	persistFile, err := comQueryInterface(link, &iidIPersistFile)
	if err != nil {
		t.Fatalf("QueryInterface(IPersistFile): %v", err)
	}
	defer comRelease(persistFile)

	exePtr, _ := windows.UTF16PtrFromString(targetExe)
	dirPtr, _ := windows.UTF16PtrFromString(workDir)
	lnkPtr, _ := windows.UTF16PtrFromString(lnkPath)

	hrPath, _, _ := syscall.SyscallN(link.vtbl.methods[20], uintptr(unsafe.Pointer(link)), uintptr(unsafe.Pointer(exePtr)))
	if int32(hrPath) < 0 {
		t.Fatalf("SetPath failed: 0x%08x", uint32(hrPath))
	}
	hrDir, _, _ := syscall.SyscallN(link.vtbl.methods[9], uintptr(unsafe.Pointer(link)), uintptr(unsafe.Pointer(dirPtr)))
	if int32(hrDir) < 0 {
		t.Fatalf("SetWorkingDirectory failed: 0x%08x", uint32(hrDir))
	}
	hrSave, _, _ := syscall.SyscallN(persistFile.vtbl.methods[6], uintptr(unsafe.Pointer(persistFile)), uintptr(unsafe.Pointer(lnkPtr)), 1)
	if int32(hrSave) < 0 {
		t.Fatalf("IPersistFile::Save failed: 0x%08x", uint32(hrSave))
	}
}

func readShortcutMetadataSTA(t *testing.T, lnkPath string) (target, workDir, aumid string) {
	t.Helper()
	link, err := createShellLinkCOM()
	if err != nil {
		t.Fatalf("createShellLinkCOM: %v", err)
	}
	defer comRelease(link)

	persistFile, err := comQueryInterface(link, &iidIPersistFile)
	if err != nil {
		t.Fatalf("QueryInterface(IPersistFile): %v", err)
	}
	defer comRelease(persistFile)

	lnkPtr, _ := windows.UTF16PtrFromString(lnkPath)
	hrLoad, _, _ := syscall.SyscallN(persistFile.vtbl.methods[5], uintptr(unsafe.Pointer(persistFile)), uintptr(unsafe.Pointer(lnkPtr)), stgmRead)
	if int32(hrLoad) < 0 {
		t.Fatalf("IPersistFile::Load failed: 0x%08x", uint32(hrLoad))
	}

	targetBuf := make([]uint16, 1024)
	_, _, _ = syscall.SyscallN(link.vtbl.methods[3], uintptr(unsafe.Pointer(link)), uintptr(unsafe.Pointer(&targetBuf[0])), uintptr(len(targetBuf)), 0, slgpRawPath)
	target = windows.UTF16ToString(targetBuf)

	dirBuf := make([]uint16, 1024)
	// IShellLinkW::GetWorkingDirectory (vtable 8)
	_, _, _ = syscall.SyscallN(link.vtbl.methods[8], uintptr(unsafe.Pointer(link)), uintptr(unsafe.Pointer(&dirBuf[0])), uintptr(len(dirBuf)))
	workDir = windows.UTF16ToString(dirBuf)

	if propStore, err := comQueryInterface(link, &iidIPropertyStore); err == nil {
		defer comRelease(propStore)
		var pv propVariant
		// IPropertyStore::GetValue (vtable 5)
		hrGet, _, _ := syscall.SyscallN(propStore.vtbl.methods[5], uintptr(unsafe.Pointer(propStore)), uintptr(unsafe.Pointer(&pkeyAppUserModelID)), uintptr(unsafe.Pointer(&pv)))
		if int32(hrGet) >= 0 && pv.vt == vtLPWSTR && pv.val != 0 {
			procLstrcpynW := kernel32.NewProc("lstrcpynW")
			outBuf := make([]uint16, 256)
			_, _, _ = procLstrcpynW.Call(uintptr(unsafe.Pointer(&outBuf[0])), pv.val, uintptr(len(outBuf)))
			aumid = windows.UTF16ToString(outBuf)
		}
		_, _, _ = procPropVariantClear.Call(uintptr(unsafe.Pointer(&pv)))
	}
	return target, workDir, aumid
}

func TestWaitForForceCloseDecision_RespondsToConfirmAndCancel(t *testing.T) {
	for _, want := range []bool{true, false} {
		app := &installerUIApp{}
		resultCh := make(chan bool, 1)
		go func() {
			resultCh <- app.waitForForceCloseDecision(1)
		}()

		for {
			app.mu.Lock()
			ready := app.waitingForceClose && app.forceCloseCh != nil
			app.mu.Unlock()
			if ready {
				break
			}
			time.Sleep(5 * time.Millisecond)
		}

		payload := `{"type":"confirmForceClose","forceClose":false}`
		if want {
			payload = `{"type":"confirmForceClose","forceClose":true}`
		}
		app.handleMessage(payload)

		if got := <-resultCh; got != want {
			t.Fatalf("waitForForceCloseDecision got %v, want %v", got, want)
		}
		app.mu.Lock()
		stillWaiting := app.waitingForceClose || app.forceCloseCh != nil
		app.mu.Unlock()
		if stillWaiting {
			t.Fatalf("expected force close wait state to be cleared")
		}
	}
}

func TestRepairShortcutsInDirSTA_RewritesLegacyTargetAndPreservesUnrelated(t *testing.T) {
	shortcutDir := t.TempDir()
	oldDir := filepath.Join(t.TempDir(), "OldTengen")
	newDir := filepath.Join(t.TempDir(), "NewTengen")

	launcherLnk := filepath.Join(shortcutDir, "Tengen.lnk")
	versionedLnk := filepath.Join(shortcutDir, "PinnedVersioned.lnk")
	otherLnk := filepath.Join(shortcutDir, "Notepad.lnk")

	oldLauncher := filepath.Join(oldDir, "Tengen.exe")
	oldVersioned := filepath.Join(oldDir, "versions", "0.1.1", "Tengen.exe")
	notepadExe := `C:\Windows\System32\notepad.exe`

	err := runInSTA(func() error {
		createTestShortcutSTA(t, launcherLnk, oldLauncher, oldDir)
		createTestShortcutSTA(t, versionedLnk, oldVersioned, filepath.Dir(oldVersioned))
		createTestShortcutSTA(t, otherLnk, notepadExe, `C:\Windows\System32`)

		updated, failed := repairShortcutsInDirSTA(shortcutDir, oldDir, newDir)
		if len(failed) != 0 {
			t.Fatalf("unexpected failed shortcuts: %v", failed)
		}
		if updated != 2 {
			t.Fatalf("expected 2 shortcuts updated, got %d", updated)
		}

		wantExe := filepath.Join(newDir, "Tengen.exe")
		for _, lnk := range []string{launcherLnk, versionedLnk} {
			gotTarget, gotDir, gotAumid := readShortcutMetadataSTA(t, lnk)
			if !SameWindowsPath(gotTarget, wantExe) {
				t.Fatalf("%s target = %q, want %q", filepath.Base(lnk), gotTarget, wantExe)
			}
			if !SameWindowsPath(gotDir, newDir) {
				t.Fatalf("%s workDir = %q, want %q", filepath.Base(lnk), gotDir, newDir)
			}
			if gotAumid != appUserModelID {
				t.Fatalf("%s AppUserModelID = %q, want %q", filepath.Base(lnk), gotAumid, appUserModelID)
			}
		}

		otherTarget, _, _ := readShortcutMetadataSTA(t, otherLnk)
		if !strings.EqualFold(otherTarget, notepadExe) {
			t.Fatalf("unrelated shortcut was modified: got %q, want %q", otherTarget, notepadExe)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("runInSTA failed: %v", err)
	}
}

func TestRewriteRunCommandIfMatches(t *testing.T) {
	oldDir := `D:\Coding\Agent\Tengen`
	newExe := `E:\My Apps\Tengen\Tengen.exe`

	cases := []struct {
		in      string
		wantOut string
		wantOk  bool
	}{
		{`"D:\Coding\Agent\Tengen\Tengen.exe" --minimized`, `"E:\My Apps\Tengen\Tengen.exe" --minimized`, true},
		{`D:\Coding\Agent\Tengen\Tengen.exe`, `"E:\My Apps\Tengen\Tengen.exe"`, true},
		{`"D:\Coding\Agent\Tengen\versions\0.1.1\Tengen.exe" --bg`, `"E:\My Apps\Tengen\Tengen.exe" --bg`, true},
		{`"C:\Other\App.exe" --flag`, "", false},
	}

	for _, tc := range cases {
		got, ok := rewriteRunCommandIfMatches(tc.in, oldDir, newExe)
		if ok != tc.wantOk || got != tc.wantOut {
			t.Fatalf("rewriteRunCommandIfMatches(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.wantOut, tc.wantOk)
		}
	}
}
