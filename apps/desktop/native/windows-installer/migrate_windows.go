//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const (
	// Must match WINDOWS_APP_USER_MODEL_ID in src/main/windows-taskbar-identity.ts
	// and AppUserModelId in build/installer.iss.
	appUserModelID = "com.tengen.desktop"

	stgmRead      = 0x00000000
	stgmReadWrite = 0x00000002
	slgpRawPath   = 0x0004
	vtLPWSTR      = 31
)

var (
	procEnumWindows              = user32.NewProc("EnumWindows")
	procGetWindowThreadProcessId = user32.NewProc("GetWindowThreadProcessId")
	procSHGetKnownFolderPath     = shell32.NewProc("SHGetKnownFolderPath")
	procPropVariantClear         = ole32.NewProc("PropVariantClear")

	// {B4BFCC3A-DB2C-424C-B029-7FE99A87C641}
	folderIDDesktop = windows.GUID{
		Data1: 0xB4BFCC3A,
		Data2: 0xDB2C,
		Data3: 0x424C,
		Data4: [8]byte{0xB0, 0x29, 0x7F, 0xE9, 0x9A, 0x87, 0xC6, 0x41},
	}

	// {00021401-0000-0000-C000-000000000046}
	clsidShellLink = windows.GUID{
		Data1: 0x00021401,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}

	// {000214F9-0000-0000-C000-000000000046}
	iidIShellLinkW = windows.GUID{
		Data1: 0x000214F9,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}

	// {0000010B-0000-0000-C000-000000000046}
	iidIPersistFile = windows.GUID{
		Data1: 0x0000010B,
		Data2: 0x0000,
		Data3: 0x0000,
		Data4: [8]byte{0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46},
	}

	// {886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}
	iidIPropertyStore = windows.GUID{
		Data1: 0x886D8EEB,
		Data2: 0x8CF2,
		Data3: 0x4446,
		Data4: [8]byte{0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99},
	}

	// PKEY_AppUserModel_ID: {9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}, 5
	pkeyAppUserModelID = propertyKey{
		fmtid: windows.GUID{
			Data1: 0x9F4C2855,
			Data2: 0x9F79,
			Data3: 0x4B39,
			Data4: [8]byte{0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3},
		},
		pid: 5,
	}
)

type propertyKey struct {
	fmtid windows.GUID
	pid   uint32
}

type propVariant struct {
	vt        uint16
	reserved1 uint16
	reserved2 uint16
	reserved3 uint16
	val       uintptr
	pad       uintptr
}

type existingInstallation struct {
	Dir            string
	DisplayVersion string
	IsUpgrade      bool
}

type runningProcess struct {
	PID  uint32
	Path string
}

func resolveDefaultFreshInstallDir() string {
	localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
	if localAppData == "" {
		if cacheDir, err := os.UserCacheDir(); err == nil {
			localAppData = cacheDir
		}
	}
	if localAppData == "" {
		if homeDir, err := os.UserHomeDir(); err == nil && homeDir != "" {
			localAppData = filepath.Join(homeDir, "AppData", "Local")
		}
	}
	if localAppData == "" {
		return `C:\Tengen`
	}
	return filepath.Join(localAppData, "Programs", "Tengen")
}

// detectExistingInstallation checks HKCU Uninstall metadata for a prior Tengen
// install and verifies the recorded directory still exists on disk so stale or
// ghost registry entries never lock the user onto a missing folder or drive.
func detectExistingInstallation() existingInstallation {
	uninstallKey := `Software\Microsoft\Windows\CurrentVersion\Uninstall\` + appID + `_is1`
	if key, err := registry.OpenKey(registry.CURRENT_USER, uninstallKey, registry.QUERY_VALUE); err == nil {
		defer key.Close()
		displayVersion, _, _ := key.GetStringValue("DisplayVersion")
		for _, valueName := range []string{"Inno Setup: App Path", "InstallLocation"} {
			if existing, _, err := key.GetStringValue(valueName); err == nil {
				cleaned := strings.TrimRight(strings.TrimSpace(existing), `\/`)
				if cleaned != "" && IsInstalledDirValid(cleaned) {
					return existingInstallation{
						Dir:            cleaned,
						DisplayVersion: strings.TrimSpace(displayVersion),
						IsUpgrade:      true,
					}
				}
			}
		}
	}
	return existingInstallation{
		Dir:       resolveDefaultFreshInstallDir(),
		IsUpgrade: false,
	}
}

func resolveDesktopDir() string {
	if procSHGetKnownFolderPath.Find() == nil {
		var pathPtr *uint16
		hr, _, _ := procSHGetKnownFolderPath.Call(
			uintptr(unsafe.Pointer(&folderIDDesktop)),
			0,
			0,
			uintptr(unsafe.Pointer(&pathPtr)),
		)
		if int32(hr) >= 0 && pathPtr != nil {
			defer procCoTaskMemFree.Call(uintptr(unsafe.Pointer(pathPtr)))
			if resolved := strings.TrimSpace(windows.UTF16PtrToString(pathPtr)); resolved != "" {
				return resolved
			}
		}
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		return filepath.Join(home, "Desktop")
	}
	return ""
}

func resolveLocalAppDataDir() string {
	if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
		return localAppData
	}
	if cacheDir, err := os.UserCacheDir(); err == nil && strings.TrimSpace(cacheDir) != "" {
		return cacheDir
	}
	return ""
}

func currentUpdateStoreRoots() []string {
	cfgBase, _ := os.UserConfigDir()
	return ResolveUpdateStoreRoots(cfgBase, resolveLocalAppDataDir())
}

// ---------------------------------------------------------------------------
// Running Tengen process detection & graceful/forced shutdown
// ---------------------------------------------------------------------------

func findRunningTengenProcesses(installDir string, storeRoots []string) []runningProcess {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil
	}
	defer windows.CloseHandle(snapshot)

	selfPID := uint32(os.Getpid())
	var entry windows.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Process32First(snapshot, &entry); err != nil {
		return nil
	}

	var matched []runningProcess
	for {
		if entry.ProcessID != 0 && entry.ProcessID != selfPID {
			exeName := windows.UTF16ToString(entry.ExeFile[:])
			if strings.EqualFold(exeName, "Tengen.exe") {
				if fullPath := queryProcessImagePath(entry.ProcessID); fullPath != "" {
					if matchesTengenProcessPath(fullPath, installDir, storeRoots) {
						matched = append(matched, runningProcess{
							PID:  entry.ProcessID,
							Path: fullPath,
						})
					}
				}
			}
		}
		if err := windows.Process32Next(snapshot, &entry); err != nil {
			break
		}
	}
	return matched
}

func matchesTengenProcessPath(execPath string, installDir string, storeRoots []string) bool {
	if strings.TrimSpace(installDir) != "" && IsTengenExecutableUnderDir(execPath, installDir) {
		return true
	}
	for _, root := range storeRoots {
		if IsVersionedTengenExecutableUnderStore(execPath, root) {
			return true
		}
	}
	return false
}

func queryProcessImagePath(pid uint32) string {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(handle)

	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(handle, 0, &buf[0], &size); err != nil {
		return ""
	}
	return windows.UTF16ToString(buf[:size])
}

func sendCloseToProcessWindows(targetPIDs map[uint32]struct{}) {
	if len(targetPIDs) == 0 {
		return
	}
	cb := syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
		var pid uint32
		_, _, _ = procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
		if _, ok := targetPIDs[pid]; ok {
			_, _, _ = procPostMessageW.Call(hwnd, wmClose, 0, 0)
		}
		return 1
	})
	_, _, _ = procEnumWindows.Call(cb, 0)
}

func requestGracefulCloseAndWait(installDir string, storeRoots []string, timeout time.Duration) []runningProcess {
	running := findRunningTengenProcesses(installDir, storeRoots)
	if len(running) == 0 {
		return nil
	}

	pids := make(map[uint32]struct{}, len(running))
	for _, proc := range running {
		pids[proc.PID] = struct{}{}
	}
	sendCloseToProcessWindows(pids)

	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		time.Sleep(200 * time.Millisecond)
		running = findRunningTengenProcesses(installDir, storeRoots)
		if len(running) == 0 {
			return nil
		}
	}
	return findRunningTengenProcesses(installDir, storeRoots)
}

func terminateRunningProcesses(installDir string, storeRoots []string, waitTimeout time.Duration) ([]runningProcess, error) {
	running := findRunningTengenProcesses(installDir, storeRoots)
	if len(running) == 0 {
		return nil, nil
	}

	var firstErr error
	for _, proc := range running {
		handle, err := windows.OpenProcess(windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, proc.PID)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		if err := windows.TerminateProcess(handle, 1); err != nil && firstErr == nil {
			firstErr = err
		}
		_, _ = windows.WaitForSingleObject(handle, 2000)
		_ = windows.CloseHandle(handle)
	}

	deadline := time.Now().Add(waitTimeout)
	for time.Now().Before(deadline) {
		remaining := findRunningTengenProcesses(installDir, storeRoots)
		if len(remaining) == 0 {
			return nil, nil
		}
		time.Sleep(150 * time.Millisecond)
	}
	remaining := findRunningTengenProcesses(installDir, storeRoots)
	return remaining, firstErr
}

// ---------------------------------------------------------------------------
// COM IShellLinkW / IPersistFile / IPropertyStore shortcut inspection & repair
// ---------------------------------------------------------------------------

func runInSTA(fn func() error) error {
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		hr, _, _ := procCoInitializeEx.Call(0, coinitApt)
		if int32(hr) >= 0 {
			defer procCoUninitialize.Call()
		}
		done <- fn()
	}()
	return <-done
}

func comQueryInterface(obj *comObject, iid *windows.GUID) (*comObject, error) {
	var out *comObject
	hr, _, _ := syscall.SyscallN(
		obj.vtbl.methods[0],
		uintptr(unsafe.Pointer(obj)),
		uintptr(unsafe.Pointer(iid)),
		uintptr(unsafe.Pointer(&out)),
	)
	if int32(hr) < 0 || out == nil {
		return nil, fmt.Errorf("QueryInterface failed: 0x%08x", uint32(hr))
	}
	return out, nil
}

func createShellLinkCOM() (*comObject, error) {
	var link *comObject
	hr, _, _ := procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidShellLink)),
		0,
		clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidIShellLinkW)),
		uintptr(unsafe.Pointer(&link)),
	)
	if int32(hr) < 0 || link == nil {
		return nil, fmt.Errorf("CoCreateInstance(ShellLink) failed: 0x%08x", uint32(hr))
	}
	return link, nil
}

func readShortcutTargetSTA(lnkPath string) (string, error) {
	link, err := createShellLinkCOM()
	if err != nil {
		return "", err
	}
	defer comRelease(link)

	persistFile, err := comQueryInterface(link, &iidIPersistFile)
	if err != nil {
		return "", err
	}
	defer comRelease(persistFile)

	pathPtr, err := windows.UTF16PtrFromString(lnkPath)
	if err != nil {
		return "", err
	}
	// IPersistFile::Load (vtable 5)
	hrLoad, _, _ := syscall.SyscallN(
		persistFile.vtbl.methods[5],
		uintptr(unsafe.Pointer(persistFile)),
		uintptr(unsafe.Pointer(pathPtr)),
		stgmRead,
	)
	if int32(hrLoad) < 0 {
		return "", fmt.Errorf("IPersistFile::Load failed: 0x%08x", uint32(hrLoad))
	}

	buf := make([]uint16, 1024)
	// IShellLinkW::GetPath (vtable 3)
	hrPath, _, _ := syscall.SyscallN(
		link.vtbl.methods[3],
		uintptr(unsafe.Pointer(link)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		0,
		slgpRawPath,
	)
	if int32(hrPath) < 0 {
		return "", fmt.Errorf("IShellLinkW::GetPath failed: 0x%08x", uint32(hrPath))
	}
	return strings.TrimSpace(windows.UTF16ToString(buf)), nil
}

func writeShortcutAppUserModelIDSTA(link *comObject, aumid string) error {
	propStore, err := comQueryInterface(link, &iidIPropertyStore)
	if err != nil {
		return err
	}
	defer comRelease(propStore)

	valPtr, err := windows.UTF16PtrFromString(aumid)
	if err != nil {
		return err
	}
	pv := propVariant{
		vt:  vtLPWSTR,
		val: uintptr(unsafe.Pointer(valPtr)),
	}
	// IPropertyStore::SetValue (vtable 6)
	hrSet, _, _ := syscall.SyscallN(
		propStore.vtbl.methods[6],
		uintptr(unsafe.Pointer(propStore)),
		uintptr(unsafe.Pointer(&pkeyAppUserModelID)),
		uintptr(unsafe.Pointer(&pv)),
	)
	runtime.KeepAlive(valPtr)
	if int32(hrSet) < 0 {
		return fmt.Errorf("IPropertyStore::SetValue failed: 0x%08x", uint32(hrSet))
	}
	// IPropertyStore::Commit (vtable 7)
	hrCommit, _, _ := syscall.SyscallN(
		propStore.vtbl.methods[7],
		uintptr(unsafe.Pointer(propStore)),
	)
	if int32(hrCommit) < 0 {
		return fmt.Errorf("IPropertyStore::Commit failed: 0x%08x", uint32(hrCommit))
	}
	return nil
}

func updateShortcutTargetSTA(lnkPath string, newExe string, newWorkDir string, aumid string) error {
	link, err := createShellLinkCOM()
	if err != nil {
		return err
	}
	defer comRelease(link)

	persistFile, err := comQueryInterface(link, &iidIPersistFile)
	if err != nil {
		return err
	}
	defer comRelease(persistFile)

	lnkPtr, err := windows.UTF16PtrFromString(lnkPath)
	if err != nil {
		return err
	}
	hrLoad, _, _ := syscall.SyscallN(
		persistFile.vtbl.methods[5],
		uintptr(unsafe.Pointer(persistFile)),
		uintptr(unsafe.Pointer(lnkPtr)),
		stgmReadWrite,
	)
	if int32(hrLoad) < 0 {
		return fmt.Errorf("IPersistFile::Load(RW) failed: 0x%08x", uint32(hrLoad))
	}

	exePtr, err := windows.UTF16PtrFromString(newExe)
	if err != nil {
		return err
	}
	dirPtr, err := windows.UTF16PtrFromString(newWorkDir)
	if err != nil {
		return err
	}

	// IShellLinkW::SetPath (vtable 20)
	hrSetPath, _, _ := syscall.SyscallN(
		link.vtbl.methods[20],
		uintptr(unsafe.Pointer(link)),
		uintptr(unsafe.Pointer(exePtr)),
	)
	if int32(hrSetPath) < 0 {
		return fmt.Errorf("IShellLinkW::SetPath failed: 0x%08x", uint32(hrSetPath))
	}

	// IShellLinkW::SetWorkingDirectory (vtable 9)
	hrSetDir, _, _ := syscall.SyscallN(
		link.vtbl.methods[9],
		uintptr(unsafe.Pointer(link)),
		uintptr(unsafe.Pointer(dirPtr)),
	)
	if int32(hrSetDir) < 0 {
		return fmt.Errorf("IShellLinkW::SetWorkingDirectory failed: 0x%08x", uint32(hrSetDir))
	}

	// IShellLinkW::SetIconLocation (vtable 17)
	hrSetIcon, _, _ := syscall.SyscallN(
		link.vtbl.methods[17],
		uintptr(unsafe.Pointer(link)),
		uintptr(unsafe.Pointer(exePtr)),
		0,
	)
	if int32(hrSetIcon) < 0 {
		return fmt.Errorf("IShellLinkW::SetIconLocation failed: 0x%08x", uint32(hrSetIcon))
	}

	if aumid != "" {
		_ = writeShortcutAppUserModelIDSTA(link, aumid)
	}

	// IPersistFile::Save (vtable 6)
	hrSave, _, _ := syscall.SyscallN(
		persistFile.vtbl.methods[6],
		uintptr(unsafe.Pointer(persistFile)),
		uintptr(unsafe.Pointer(lnkPtr)),
		1,
	)
	if int32(hrSave) < 0 {
		return fmt.Errorf("IPersistFile::Save failed: 0x%08x", uint32(hrSave))
	}
	return nil
}

// repairShortcutsInDirSTA rewrites every .lnk file in dir whose target points
// at Tengen.exe under oldDir so it points to newDir\Tengen.exe instead.
func repairShortcutsInDirSTA(dir string, oldDir string, newDir string) (updated int, failed []string) {
	cleanedDir := strings.TrimSpace(dir)
	if cleanedDir == "" {
		return 0, nil
	}
	entries, err := os.ReadDir(cleanedDir)
	if err != nil {
		return 0, nil
	}

	newExe := filepath.Join(newDir, "Tengen.exe")
	for _, entry := range entries {
		if entry.IsDir() || !strings.EqualFold(filepath.Ext(entry.Name()), ".lnk") {
			continue
		}
		lnkPath := filepath.Join(cleanedDir, entry.Name())
		target, readErr := readShortcutTargetSTA(lnkPath)
		if readErr != nil || target == "" {
			continue
		}
		if !IsTengenExecutableUnderDir(target, oldDir) {
			continue
		}
		if err := updateShortcutTargetSTA(lnkPath, newExe, newDir, appUserModelID); err != nil {
			failed = append(failed, lnkPath)
			continue
		}
		updated++
	}
	return updated, failed
}

// repairMigratedShortcuts updates Taskbar pinned, Desktop, Start Menu shortcuts
// and any HKCU Run entries referencing oldDir so only one launch path remains.
func repairMigratedShortcuts(oldDir string, newDir string) []string {
	var failed []string
	var dirs []string

	if desktopDir := resolveDesktopDir(); desktopDir != "" {
		dirs = append(dirs, desktopDir)
	}
	if appData, err := os.UserConfigDir(); err == nil && strings.TrimSpace(appData) != "" {
		dirs = append(dirs,
			filepath.Join(appData, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar"),
			filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Tengen"),
		)
	}

	_ = runInSTA(func() error {
		for _, dir := range dirs {
			_, dirFailed := repairShortcutsInDirSTA(dir, oldDir, newDir)
			failed = append(failed, dirFailed...)
		}
		return nil
	})

	repairUserRunRegistry(oldDir, newDir)
	return failed
}

func hasDesktopShortcutForDir(installDir string) bool {
	desktopDir := resolveDesktopDir()
	if desktopDir == "" || strings.TrimSpace(installDir) == "" {
		return false
	}
	found := false
	_ = runInSTA(func() error {
		entries, err := os.ReadDir(desktopDir)
		if err != nil {
			return nil
		}
		for _, entry := range entries {
			if entry.IsDir() || !strings.EqualFold(filepath.Ext(entry.Name()), ".lnk") {
				continue
			}
			target, readErr := readShortcutTargetSTA(filepath.Join(desktopDir, entry.Name()))
			if readErr == nil && IsTengenExecutableUnderDir(target, installDir) {
				found = true
				return nil
			}
		}
		return nil
	})
	return found
}

// repairUserRunRegistry defensively updates any HKCU\...\Run startup entry
// whose command points to oldDir\Tengen.exe.
func repairUserRunRegistry(oldDir string, newDir string) {
	key, err := registry.OpenKey(
		registry.CURRENT_USER,
		`Software\Microsoft\Windows\CurrentVersion\Run`,
		registry.QUERY_VALUE|registry.SET_VALUE,
	)
	if err != nil {
		return
	}
	defer key.Close()

	names, err := key.ReadValueNames(0)
	if err != nil {
		return
	}
	newExe := filepath.Join(newDir, "Tengen.exe")
	for _, name := range names {
		val, valType, readErr := key.GetStringValue(name)
		if readErr != nil || (valType != registry.SZ && valType != registry.EXPAND_SZ) {
			continue
		}
		if updated, ok := rewriteRunCommandIfMatches(val, oldDir, newExe); ok {
			_ = key.SetStringValue(name, updated)
		}
	}
}

func rewriteRunCommandIfMatches(command string, oldDir string, newExe string) (string, bool) {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return "", false
	}
	var exePart, rest string
	quoted := false
	if strings.HasPrefix(trimmed, `"`) {
		end := strings.Index(trimmed[1:], `"`)
		if end <= 0 {
			return "", false
		}
		exePart = trimmed[1 : 1+end]
		rest = trimmed[2+end:]
		quoted = true
	} else {
		if idx := strings.IndexAny(trimmed, " \t"); idx > 0 {
			exePart = trimmed[:idx]
			rest = trimmed[idx:]
		} else {
			exePart = trimmed
		}
	}
	if !IsTengenExecutableUnderDir(exePart, oldDir) {
		return "", false
	}
	if quoted || strings.Contains(newExe, " ") {
		return `"` + newExe + `"` + rest, true
	}
	return newExe + rest, true
}
