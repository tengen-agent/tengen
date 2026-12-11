//go:build windows

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var errWebViewUnavailable = errors.New("Microsoft Edge WebView2 Runtime is unavailable")

const (
	windowWidthDIP  = 520
	windowHeightDIP = 532

	wsPopup       = 0x80000000
	wsMinimizeBox = 0x00020000
	wsSysMenu     = 0x00080000
	wsVisible     = 0x10000000

	wsExAppWindow = 0x00040000

	swShow     = 5
	swMinimize = 6

	wmDestroy      = 0x0002
	wmSize         = 0x0005
	wmClose        = 0x0010
	wmNcLButtonDn  = 0x00A1
	wmAppDispatch  = 0x8000 + 1
	htCaption      = 2
	smCxScreen     = 0
	smCyScreen     = 1
	idcArrow       = 32512
	mbIconError    = 0x00000010
	coinitApt      = 0x2

	dwmwaUseImmersiveDarkMode   = 20
	dwmwaWindowCornerPreference = 33
	dwmwcpRound                 = 2

	fosPickFolders     = 0x00000020
	fosForceFileSystem = 0x00000040
	fosPathMustExist   = 0x00000800
	sigdnFileSysPath   = 0x80058000
	clsctxInprocServer = 0x1
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	ole32    = windows.NewLazySystemDLL("ole32.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")
	dwmapi   = windows.NewLazySystemDLL("dwmapi.dll")

	procRegisterClassExW              = user32.NewProc("RegisterClassExW")
	procCreateWindowExW               = user32.NewProc("CreateWindowExW")
	procDefWindowProcW                = user32.NewProc("DefWindowProcW")
	procShowWindow                    = user32.NewProc("ShowWindow")
	procUpdateWindow                  = user32.NewProc("UpdateWindow")
	procDestroyWindow                 = user32.NewProc("DestroyWindow")
	procGetMessageW                   = user32.NewProc("GetMessageW")
	procTranslateMessage              = user32.NewProc("TranslateMessage")
	procDispatchMessageW              = user32.NewProc("DispatchMessageW")
	procPostQuitMessage               = user32.NewProc("PostQuitMessage")
	procPostMessageW                  = user32.NewProc("PostMessageW")
	procSendMessageW                  = user32.NewProc("SendMessageW")
	procReleaseCapture                = user32.NewProc("ReleaseCapture")
	procGetSystemMetrics              = user32.NewProc("GetSystemMetrics")
	procLoadCursorW                   = user32.NewProc("LoadCursorW")
	procLoadIconW                     = user32.NewProc("LoadIconW")
	procMessageBoxW                   = user32.NewProc("MessageBoxW")
	procSetProcessDpiAwarenessContext = user32.NewProc("SetProcessDpiAwarenessContext")
	procGetDpiForWindow               = user32.NewProc("GetDpiForWindow")
	procGetDpiForSystem               = user32.NewProc("GetDpiForSystem")

	procGetModuleHandleW       = kernel32.NewProc("GetModuleHandleW")
	procGetUserDefaultUILang   = kernel32.NewProc("GetUserDefaultUILanguage")
	procCoInitializeEx         = ole32.NewProc("CoInitializeEx")
	procCoUninitialize         = ole32.NewProc("CoUninitialize")
	procCoCreateInstance       = ole32.NewProc("CoCreateInstance")
	procCoTaskMemFree          = ole32.NewProc("CoTaskMemFree")
	procSHCreateItemFromPath   = shell32.NewProc("SHCreateItemFromParsingName")
	procDwmSetWindowAttribute  = dwmapi.NewProc("DwmSetWindowAttribute")
	procDwmExtendFrameIntoArea = dwmapi.NewProc("DwmExtendFrameIntoClientArea")
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type winPoint struct {
	x int32
	y int32
}

type winMsg struct {
	hwnd     uintptr
	message  uint32
	wParam   uintptr
	lParam   uintptr
	time     uint32
	pt       winPoint
	lPrivate uint32
}

type dwmMargins struct {
	cxLeftWidth    int32
	cxRightWidth   int32
	cyTopHeight    int32
	cyBottomHeight int32
}

type uiIncomingMessage struct {
	Type              string `json:"type"`
	Dir               string `json:"dir,omitempty"`
	DataDir           string `json:"dataDir,omitempty"`
	CreateDesktopIcon bool   `json:"createDesktopIcon,omitempty"`
	MigrateInstallDir bool   `json:"migrateInstallDir,omitempty"`
	ForceClose        bool   `json:"forceClose,omitempty"`
}

type installerUIApp struct {
	outerExePath       string
	preview            bool
	hwnd               uintptr
	chromium           *edge.Chromium
	locale             string
	theme              string
	defaultDir         string
	defaultDataDir     string
	installedVersion   string
	isUpgrade          bool
	hasDesktopShortcut bool

	mu                sync.Mutex
	queue             []func()
	installing        bool
	waitingForceClose bool
	forceCloseCh      chan bool
	installedDir      string
	lastInstallLog    string
}

var activeApp *installerUIApp

func configureChildProcess(cmd *exec.Cmd, hideWindow bool) {
	if hideWindow {
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	}
}

func showFatalError(message string) {
	if message == "" {
		message = "Tengen Setup failed to start."
	}
	titlePtr, _ := windows.UTF16PtrFromString("Tengen Setup")
	msgPtr, _ := windows.UTF16PtrFromString(message)
	_, _, _ = procMessageBoxW.Call(0, uintptr(unsafe.Pointer(msgPtr)), uintptr(unsafe.Pointer(titlePtr)), mbIconError)
}

func detectSystemLocale() string {
	langID, _, _ := procGetUserDefaultUILang.Call()
	// Primary language ID 0x04 is LANG_CHINESE.
	if (langID & 0x3FF) == 0x04 {
		return "zh"
	}
	return "en"
}

func detectSystemTheme() string {
	key, err := registry.OpenKey(
		registry.CURRENT_USER,
		`Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`,
		registry.QUERY_VALUE,
	)
	if err != nil {
		return "dark"
	}
	defer key.Close()

	val, _, err := key.GetIntegerValue("AppsUseLightTheme")
	if err != nil {
		return "dark"
	}
	if val == 1 {
		return "light"
	}
	return "dark"
}

func resolveInitialInstallDir() (dir string, isUpgrade bool) {
	detected := detectExistingInstallation()
	return detected.Dir, detected.IsUpgrade
}

func queryDriveFreeBytes(dir string) uint64 {
	trimmed := strings.TrimSpace(dir)
	if len(trimmed) < 2 || trimmed[1] != ':' {
		return 0
	}
	root := trimmed[:2] + `\`
	rootPtr, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return 0
	}
	var freeBytesAvailable uint64
	if err := windows.GetDiskFreeSpaceEx(rootPtr, &freeBytesAvailable, nil, nil); err != nil {
		return 0
	}
	return freeBytesAvailable
}

func localizeValidationError(err error, locale string) string {
	if err == nil {
		return ""
	}
	if locale != "zh" {
		return err.Error()
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "empty"):
		return "安装路径不能为空"
	case strings.Contains(msg, "drive root"):
		return "不能直接安装到磁盘根目录，请选择子文件夹"
	case strings.Contains(msg, "invalid path characters"):
		return "路径包含非法字符"
	case strings.Contains(msg, "must be different from current"):
		return "请选择与当前安装位置不同的新目录"
	case strings.Contains(msg, "cannot overlap with current"):
		return "迁移目标目录不能与当前安装位置重叠"
	case strings.Contains(msg, "overlap"):
		return "数据存储目录不能与程序安装位置重叠"
	default:
		return "请输入有效的 Windows 本地绝对路径（例如 D:\\Programs\\Tengen）"
	}
}

func resolveDefaultDataDir() string {
	if configDir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(configDir) != "" {
		if raw, readErr := os.ReadFile(filepath.Join(configDir, "Tengen", "home-pointer.json")); readErr == nil {
			var parsed struct {
				SchemaVersion int    `json:"schemaVersion"`
				TengenHome    string `json:"tengenHome"`
			}
			if json.Unmarshal(raw, &parsed) == nil && parsed.SchemaVersion == 1 && strings.TrimSpace(parsed.TengenHome) != "" {
				return strings.TrimRight(strings.TrimSpace(parsed.TengenHome), `\/`)
			}
		}
	}
	if homeDir, err := os.UserHomeDir(); err == nil && strings.TrimSpace(homeDir) != "" {
		return filepath.Join(homeDir, ".tengen")
	}
	return `C:\TengenData`
}

func (a *installerUIApp) postUI(fn func()) {
	a.mu.Lock()
	a.queue = append(a.queue, fn)
	a.mu.Unlock()
	if a.hwnd != 0 {
		_, _, _ = procPostMessageW.Call(a.hwnd, wmAppDispatch, 0, 0)
	}
}

func (a *installerUIApp) drainQueue() {
	for {
		a.mu.Lock()
		if len(a.queue) == 0 {
			a.mu.Unlock()
			return
		}
		fn := a.queue[0]
		a.queue = a.queue[1:]
		a.mu.Unlock()
		fn()
	}
}

func (a *installerUIApp) callJS(method string, payload any) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return
	}
	script := fmt.Sprintf("window.__tengenInstaller && window.__tengenInstaller.%s(%s);", method, string(encoded))
	a.postUI(func() {
		if a.chromium != nil {
			a.chromium.Eval(script)
		}
	})
}

func (a *installerUIApp) handleMessage(raw string) {
	var msg uiIncomingMessage
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		return
	}

	switch msg.Type {
	case "ready":
		existingDir := ""
		if a.isUpgrade {
			existingDir = a.defaultDir
		}
		a.callJS("init", map[string]any{
			"version":            appVersion,
			"arch":               appArch,
			"locale":             a.locale,
			"theme":              a.theme,
			"defaultDir":         a.defaultDir,
			"existingDir":        existingDir,
			"installedVersion":   a.installedVersion,
			"defaultDataDir":     a.defaultDataDir,
			"isUpgrade":          a.isUpgrade,
			"hasDesktopShortcut": a.hasDesktopShortcut,
			"freeSpaceBytes":     queryDriveFreeBytes(a.defaultDir),
			"dataFreeSpaceBytes": queryDriveFreeBytes(a.defaultDataDir),
			"hasExistingData":    HasExistingTengenData(a.defaultDataDir),
			"preview":            a.preview,
		})

	case "drag":
		a.postUI(func() {
			_, _, _ = procReleaseCapture.Call()
			_, _, _ = procSendMessageW.Call(a.hwnd, wmNcLButtonDn, htCaption, 0)
		})

	case "minimize":
		a.postUI(func() {
			_, _, _ = procShowWindow.Call(a.hwnd, swMinimize)
		})

	case "close":
		a.postUI(func() {
			a.mu.Lock()
			busy := a.installing && !a.waitingForceClose
			ch := a.forceCloseCh
			if a.waitingForceClose {
				a.waitingForceClose = false
				a.forceCloseCh = nil
			}
			a.mu.Unlock()
			if ch != nil {
				select {
				case ch <- false:
				default:
				}
			}
			if !busy {
				_, _, _ = procDestroyWindow.Call(a.hwnd)
			}
		})

	case "validateDir":
		if a.isUpgrade && !msg.MigrateInstallDir {
			a.callJS("setValidation", map[string]any{
				"freeSpaceBytes":     queryDriveFreeBytes(a.defaultDir),
				"error":              "",
				"dataFreeSpaceBytes": queryDriveFreeBytes(a.defaultDataDir),
				"dataError":          "",
				"hasExistingData":    HasExistingTengenData(a.defaultDataDir),
			})
			return
		}
		var err error
		var dataErr error
		if a.isUpgrade && msg.MigrateInstallDir {
			err = ValidateWindowsMigrateDir(msg.Dir, a.defaultDir, a.defaultDataDir)
		} else {
			err = ValidateWindowsInstallDir(msg.Dir)
			dataErr = ValidateWindowsDataDir(msg.DataDir, msg.Dir)
		}
		a.callJS("setValidation", map[string]any{
			"freeSpaceBytes":     queryDriveFreeBytes(msg.Dir),
			"error":              localizeValidationError(err, a.locale),
			"dataFreeSpaceBytes": queryDriveFreeBytes(msg.DataDir),
			"dataError":          localizeValidationError(dataErr, a.locale),
			"hasExistingData":    HasExistingTengenData(msg.DataDir),
		})

	case "validateDataDir":
		if a.isUpgrade {
			return
		}
		dataErr := ValidateWindowsDataDir(msg.DataDir, msg.Dir)
		a.callJS("setDataValidation", map[string]any{
			"dataFreeSpaceBytes": queryDriveFreeBytes(msg.DataDir),
			"dataError":          localizeValidationError(dataErr, a.locale),
			"hasExistingData":    HasExistingTengenData(msg.DataDir),
		})

	case "browse":
		if a.isUpgrade && !msg.MigrateInstallDir {
			return
		}
		// Defer opening the modal IFileOpenDialog out of WebView2's COM message
		// callback so the message pump never re-enters WebView2.
		currentDir := msg.Dir
		currentDataDir := msg.DataDir
		migrate := msg.MigrateInstallDir
		a.postUI(func() {
			selected, ok := pickFolderDialog(a.hwnd, currentDir, a.locale)
			if !ok {
				return
			}
			normalized := NormalizePickedDir(selected)
			var err error
			var dataErr error
			if a.isUpgrade && migrate {
				err = ValidateWindowsMigrateDir(normalized, a.defaultDir, a.defaultDataDir)
			} else {
				err = ValidateWindowsInstallDir(normalized)
				dataErr = ValidateWindowsDataDir(currentDataDir, normalized)
			}
			a.callJS("setDirectory", map[string]any{
				"dir":                normalized,
				"freeSpaceBytes":     queryDriveFreeBytes(normalized),
				"error":              localizeValidationError(err, a.locale),
				"dataFreeSpaceBytes": queryDriveFreeBytes(currentDataDir),
				"dataError":          localizeValidationError(dataErr, a.locale),
				"hasExistingData":    HasExistingTengenData(currentDataDir),
			})
		})

	case "browseDataDir":
		if a.isUpgrade {
			return
		}
		currentDir := msg.Dir
		currentDataDir := msg.DataDir
		a.postUI(func() {
			selected, ok := pickFolderDialog(a.hwnd, currentDataDir, a.locale)
			if !ok {
				return
			}
			normalized := strings.TrimRight(strings.TrimSpace(selected), `\/`)
			if !HasExistingTengenData(normalized) {
				normalized = NormalizePickedDataDir(normalized)
			}
			dataErr := ValidateWindowsDataDir(normalized, currentDir)
			a.callJS("setDataDirectory", map[string]any{
				"dataDir":            normalized,
				"dataFreeSpaceBytes": queryDriveFreeBytes(normalized),
				"dataError":          localizeValidationError(dataErr, a.locale),
				"hasExistingData":    HasExistingTengenData(normalized),
			})
		})

	case "install":
		a.startInstall(msg.Dir, msg.DataDir, msg.CreateDesktopIcon, msg.MigrateInstallDir)

	case "confirmForceClose":
		a.mu.Lock()
		ch := a.forceCloseCh
		a.forceCloseCh = nil
		a.waitingForceClose = false
		a.mu.Unlock()
		if ch != nil {
			select {
			case ch <- msg.ForceClose:
			default:
			}
		}

	case "launch":
		a.mu.Lock()
		dir := a.installedDir
		a.mu.Unlock()
		if dir != "" {
			target := filepath.Join(dir, "Tengen.exe")
			if info, err := os.Stat(target); err == nil && !info.IsDir() {
				cmd := exec.Command(target)
				cmd.Dir = dir
				// Do not set HideWindow; see native/windows-launcher/main.go.
				if err := cmd.Start(); err == nil && cmd.Process != nil {
					_ = cmd.Process.Release()
				}
			}
		}
		a.postUI(func() {
			_, _, _ = procDestroyWindow.Call(a.hwnd)
		})

	case "openLog":
		a.mu.Lock()
		logPath := a.lastInstallLog
		a.mu.Unlock()
		if logPath != "" {
			cmd := exec.Command("notepad.exe", logPath)
			_ = cmd.Start()
		}
	}
}

func (a *installerUIApp) waitForForceCloseDecision(processCount int) bool {
	ch := make(chan bool, 1)
	a.mu.Lock()
	a.forceCloseCh = ch
	a.waitingForceClose = true
	a.mu.Unlock()

	a.callJS("promptForceClose", map[string]any{
		"processCount": processCount,
	})

	decision := <-ch
	a.mu.Lock()
	if a.forceCloseCh == ch {
		a.forceCloseCh = nil
	}
	a.waitingForceClose = false
	a.mu.Unlock()
	return decision
}

func formatCleanupWarning(oldDir string, remainingOld []string, failedShortcuts []string, locale string) string {
	if len(remainingOld) == 0 && len(failedShortcuts) == 0 {
		return ""
	}
	if locale == "zh" {
		if len(remainingOld) > 0 && len(failedShortcuts) > 0 {
			return fmt.Sprintf("已更新并迁移到新位置，但旧目录 %s 中仍有部分文件被占用，且部分快捷方式未能自动更新，请稍后手动清理。", oldDir)
		}
		if len(remainingOld) > 0 {
			return fmt.Sprintf("已更新并迁移到新位置，但旧目录 %s 中仍有部分文件被占用未能完全删除，请稍后手动清理。", oldDir)
		}
		return "已更新并迁移到新位置，但有部分快捷方式未能自动更新，请重新固定或更新快捷方式。"
	}
	if len(remainingOld) > 0 && len(failedShortcuts) > 0 {
		return fmt.Sprintf("Updated and moved to the new location, but some files in %s were still in use and some shortcuts could not be updated automatically.", oldDir)
	}
	if len(remainingOld) > 0 {
		return fmt.Sprintf("Updated and moved to the new location, but some files in %s could not be removed because they were in use. You can delete them manually later.", oldDir)
	}
	return "Updated and moved to the new location, but some shortcuts could not be updated automatically."
}

func (a *installerUIApp) startInstall(targetDir string, targetDataDir string, createDesktopIcon bool, migrateInstallDir bool) {
	migrate := a.isUpgrade && migrateInstallDir
	oldDir := a.defaultDir

	var cleanedDir string
	if a.isUpgrade && !migrate {
		// Enforce in-place update on the Go side regardless of frontend payload.
		cleanedDir = oldDir
	} else {
		cleanedDir = strings.TrimRight(strings.TrimSpace(targetDir), `\/`)
	}

	if migrate {
		if err := ValidateWindowsMigrateDir(cleanedDir, oldDir, a.defaultDataDir); err != nil {
			a.callJS("setValidation", map[string]any{
				"freeSpaceBytes": queryDriveFreeBytes(cleanedDir),
				"error":          localizeValidationError(err, a.locale),
			})
			return
		}
	} else if err := ValidateWindowsInstallDir(cleanedDir); err != nil {
		a.callJS("setValidation", map[string]any{
			"freeSpaceBytes": queryDriveFreeBytes(cleanedDir),
			"error":          localizeValidationError(err, a.locale),
		})
		return
	}

	cleanedDataDir := strings.TrimRight(strings.TrimSpace(targetDataDir), `\/`)
	if !a.isUpgrade {
		if cleanedDataDir == "" {
			cleanedDataDir = a.defaultDataDir
		}
		if err := ValidateWindowsDataDir(cleanedDataDir, cleanedDir); err != nil {
			a.callJS("setDataValidation", map[string]any{
				"dataFreeSpaceBytes": queryDriveFreeBytes(cleanedDataDir),
				"dataError":          localizeValidationError(err, a.locale),
				"hasExistingData":    HasExistingTengenData(cleanedDataDir),
			})
			return
		}
	}

	homeDir, _ := os.UserHomeDir()
	defaultSystemHome := filepath.Join(homeDir, ".tengen")
	customDataDir := !a.isUpgrade && cleanedDataDir != "" && !strings.EqualFold(cleanedDataDir, defaultSystemHome)
	innoDataDir := ""
	innoUpdateCacheDir := ""
	if customDataDir {
		innoDataDir = cleanedDataDir
		innoUpdateCacheDir = filepath.Join(cleanedDataDir, "updates", "cache", "tengen-updater")
	}

	a.mu.Lock()
	if a.installing {
		a.mu.Unlock()
		return
	}
	a.installing = true
	a.installedDir = cleanedDir
	a.lastInstallLog = ""
	a.mu.Unlock()

	go func() {
		storeRoots := currentUpdateStoreRoots()
		if a.isUpgrade {
			if running := findRunningTengenProcesses(oldDir, storeRoots); len(running) > 0 {
				a.callJS("setProgress", map[string]any{
					"percent": 1,
					"stage":   "closing",
					"dir":     cleanedDir,
				})
				remaining := requestGracefulCloseAndWait(oldDir, storeRoots, 4*time.Second)
				if len(remaining) > 0 {
					if !a.waitForForceCloseDecision(len(remaining)) {
						a.mu.Lock()
						a.installing = false
						a.mu.Unlock()
						a.callJS("cancelInstall", map[string]any{})
						return
					}
					a.callJS("setProgress", map[string]any{
						"percent": 1,
						"stage":   "closing",
						"dir":     cleanedDir,
					})
					stillRunning, termErr := terminateRunningProcesses(oldDir, storeRoots, 3*time.Second)
					if len(stillRunning) > 0 {
						msg := "Unable to close the running Tengen process. Please exit Tengen manually and retry."
						if a.locale == "zh" {
							msg = "无法自动关闭正在运行的 Tengen 进程，请手动完全退出 Tengen 后重试。"
						}
						if termErr != nil {
							msg = fmt.Sprintf("%s (%v)", msg, termErr)
						}
						a.finishWithError(msg, "")
						return
					}
				}
			}
		}

		a.callJS("setProgress", map[string]any{
			"percent": 1,
			"stage":   "extract",
			"dir":     cleanedDir,
		})

		workDir, err := os.MkdirTemp("", "tengen-setup-run-*")
		if err != nil {
			msg := fmt.Sprintf("Failed to create temporary directory: %v", err)
			if a.locale == "zh" {
				msg = fmt.Sprintf("无法创建临时目录：%v", err)
			}
			a.finishWithError(msg, "")
			return
		}

		innerPath := filepath.Join(workDir, "tengen-inno-setup.exe")
		progressPath := filepath.Join(workDir, "progress")
		logPath := filepath.Join(workDir, "install.log")

		lastPct := 1
		err = ExtractPayload(a.outerExePath, innerPath, func(written, total int64) {
			if total <= 0 {
				return
			}
			pct := 1 + int((written*11)/total)
			if pct > lastPct {
				lastPct = pct
				a.callJS("setProgress", map[string]any{
					"percent": pct,
					"stage":   "extract",
					"dir":     cleanedDir,
				})
			}
		})
		if err != nil {
			_ = os.RemoveAll(workDir)
			a.finishWithError(err.Error(), "")
			return
		}

		a.callJS("setProgress", map[string]any{
			"percent": 12,
			"stage":   "install",
			"dir":     cleanedDir,
		})

		innoArgs := BuildWebViewInstallArgs(InstallOptions{
			InstallDir:        cleanedDir,
			DataDir:           innoDataDir,
			UpdateCacheDir:    innoUpdateCacheDir,
			CreateDesktopIcon: createDesktopIcon,
			ProgressFilePath:  progressPath,
			LogFilePath:       logPath,
			OuterExePath:      a.outerExePath,
		})

		cmd := exec.Command(innerPath, innoArgs...)
		configureChildProcess(cmd, true)
		if err := cmd.Start(); err != nil {
			_ = os.RemoveAll(workDir)
			a.finishWithError(fmt.Sprintf("Failed to start installer engine: %v", err), "")
			return
		}

		donePoll := make(chan struct{})
		go func() {
			ticker := time.NewTicker(180 * time.Millisecond)
			defer ticker.Stop()
			reported := 12
			for {
				select {
				case <-donePoll:
					return
				case <-ticker.C:
					raw, readErr := os.ReadFile(progressPath)
					if readErr != nil {
						continue
					}
					if innoPct, ok := ParseProgressFile(string(raw)); ok {
						overall := MapOverallProgressForMode(innoPct, migrate)
						if overall > reported {
							reported = overall
							stage := "install"
							if !migrate && overall >= 92 {
								stage = "finalize"
							}
							a.callJS("setProgress", map[string]any{
								"percent": overall,
								"stage":   stage,
								"dir":     cleanedDir,
							})
						}
					}
				}
			}
		}()

		waitErr := cmd.Wait()
		close(donePoll)

		if waitErr != nil {
			// Retain install.log in a stable temp path for user inspection while
			// removing the large extracted Inno binary immediately.
			_ = os.Remove(innerPath)
			_ = os.Remove(progressPath)
			retainedLog := ""
			if info, statErr := os.Stat(logPath); statErr == nil && !info.IsDir() {
				retainedLog = logPath
			} else {
				_ = os.RemoveAll(workDir)
			}
			a.finishWithError(formatInnoError(waitErr, a.locale), retainedLog)
			return
		}

		_ = os.RemoveAll(workDir)
		if customDataDir {
			if cfgBase, cfgErr := os.UserConfigDir(); cfgErr == nil && strings.TrimSpace(cfgBase) != "" {
				_ = WriteBootstrapPointer(cfgBase, cleanedDataDir)
			}
		}
		ClearUpdateStorePointers(currentUpdateStoreRoots())

		cleanupWarning := ""
		if migrate {
			a.callJS("setProgress", map[string]any{
				"percent": 92,
				"stage":   "migrate",
				"dir":     cleanedDir,
			})
			failedShortcuts := repairMigratedShortcuts(oldDir, cleanedDir)

			a.callJS("setProgress", map[string]any{
				"percent": 96,
				"stage":   "migrate",
				"dir":     cleanedDir,
			})
			remainingOld, cleanupErr := CleanupOldInstallDirWithRetry(oldDir, 5, 300*time.Millisecond)
			if cleanupErr != nil && len(remainingOld) == 0 {
				remainingOld = []string{oldDir}
			}
			cleanupWarning = formatCleanupWarning(oldDir, remainingOld, failedShortcuts, a.locale)
			a.defaultDir = cleanedDir
		}

		a.callJS("setProgress", map[string]any{
			"percent": 100,
			"stage":   "finalize",
			"dir":     cleanedDir,
		})
		a.mu.Lock()
		a.installing = false
		a.mu.Unlock()
		a.callJS("setDone", map[string]any{
			"dir":            cleanedDir,
			"migrated":       migrate,
			"oldDir":         oldDir,
			"cleanupWarning": cleanupWarning,
		})
	}()
}

func (a *installerUIApp) finishWithError(message string, logPath string) {
	a.mu.Lock()
	a.installing = false
	a.lastInstallLog = logPath
	a.mu.Unlock()
	a.callJS("setError", map[string]any{
		"message": message,
		"hasLog":  logPath != "",
	})
}

func formatInnoError(err error, locale string) string {
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		code := exitErr.ExitCode()
		if locale == "zh" {
			return fmt.Sprintf("安装引擎退出（错误码 %d）。如果 Tengen 正在运行，请先完全退出后重试。", code)
		}
		return fmt.Sprintf("Installer engine exited with code %d. Please close Tengen if it is running and retry.", code)
	}
	return err.Error()
}

func wndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	app := activeApp
	switch msg {
	case wmAppDispatch:
		if app != nil {
			app.drainQueue()
		}
		return 0

	case wmSize:
		if app != nil && app.chromium != nil {
			app.chromium.Resize()
		}
		return 0

	case wmClose:
		if app != nil {
			app.mu.Lock()
			busy := app.installing && !app.waitingForceClose
			ch := app.forceCloseCh
			if app.waitingForceClose {
				app.waitingForceClose = false
				app.forceCloseCh = nil
			}
			app.mu.Unlock()
			if ch != nil {
				select {
				case ch <- false:
				default:
				}
			}
			if busy {
				return 0
			}
		}
		_, _, _ = procDestroyWindow.Call(hwnd)
		return 0

	case wmDestroy:
		if app != nil && app.chromium != nil {
			app.chromium.ShuttingDown()
		}
		_, _, _ = procPostQuitMessage.Call(0)
		return 0
	}

	ret, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

func enablePerMonitorDPI() {
	if procSetProcessDpiAwarenessContext.Find() == nil {
		// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
		const perMonitorAwareV2 = ^uintptr(3)
		_, _, _ = procSetProcessDpiAwarenessContext.Call(perMonitorAwareV2)
	}
}

func currentSystemDPI() int {
	if procGetDpiForSystem.Find() == nil {
		dpi, _, _ := procGetDpiForSystem.Call()
		if dpi >= 96 {
			return int(dpi)
		}
	}
	return 96
}

func applyWindowChrome(hwnd uintptr, dark bool) {
	if procDwmSetWindowAttribute.Find() == nil {
		var darkVal int32
		if dark {
			darkVal = 1
		}
		_, _, _ = procDwmSetWindowAttribute.Call(
			hwnd,
			dwmwaUseImmersiveDarkMode,
			uintptr(unsafe.Pointer(&darkVal)),
			unsafe.Sizeof(darkVal),
		)

		cornerPref := int32(dwmwcpRound)
		_, _, _ = procDwmSetWindowAttribute.Call(
			hwnd,
			dwmwaWindowCornerPreference,
			uintptr(unsafe.Pointer(&cornerPref)),
			unsafe.Sizeof(cornerPref),
		)
	}

	if procDwmExtendFrameIntoArea.Find() == nil {
		margins := dwmMargins{1, 1, 1, 1}
		_, _, _ = procDwmExtendFrameIntoArea.Call(hwnd, uintptr(unsafe.Pointer(&margins)))
	}
}

func runInstallerUI(outerExePath string, preview bool) error {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	// Verify WebView2 Runtime availability before creating any window so we can
	// fall back cleanly to the embedded Inno Setup wizard if it is absent.
	browserVersion, err := webviewloader.GetAvailableCoreWebView2BrowserVersionString("")
	if err != nil || strings.TrimSpace(browserVersion) == "" {
		return errWebViewUnavailable
	}

	// Verify the payload exists up front unless running in --preview mode.
	if !preview {
		file, openErr := os.Open(outerExePath)
		if openErr != nil {
			return openErr
		}
		info, statErr := file.Stat()
		if statErr != nil {
			_ = file.Close()
			return statErr
		}
		_, overlayErr := FindOverlay(file, info.Size())
		_ = file.Close()
		if overlayErr != nil {
			return overlayErr
		}
	}

	html, err := renderInstallerHTML()
	if err != nil {
		return fmt.Errorf("render installer UI: %w", err)
	}

	enablePerMonitorDPI()
	_, _, _ = procCoInitializeEx.Call(0, coinitApt)
	defer procCoUninitialize.Call()

	wv2DataDir, err := os.MkdirTemp("", "tengen-installer-wv2-*")
	if err != nil {
		return err
	}
	defer func() {
		for range 8 {
			if os.RemoveAll(wv2DataDir) == nil {
				return
			}
			time.Sleep(60 * time.Millisecond)
		}
	}()

	detected := detectExistingInstallation()
	hasDesktopShortcut := false
	if detected.IsUpgrade {
		hasDesktopShortcut = hasDesktopShortcutForDir(detected.Dir)
	}
	app := &installerUIApp{
		outerExePath:       outerExePath,
		preview:            preview,
		locale:             detectSystemLocale(),
		theme:              detectSystemTheme(),
		defaultDir:         detected.Dir,
		defaultDataDir:     resolveDefaultDataDir(),
		installedVersion:   detected.DisplayVersion,
		isUpgrade:          detected.IsUpgrade,
		hasDesktopShortcut: hasDesktopShortcut,
	}
	activeApp = app
	defer func() { activeApp = nil }()

	hInstance, _, _ := procGetModuleHandleW.Call(0)
	className, _ := windows.UTF16PtrFromString("TengenInstallerWindowClass")
	windowTitle, _ := windows.UTF16PtrFromString("Tengen Setup")

	iconHandle, _, _ := procLoadIconW.Call(hInstance, 1)
	if iconHandle == 0 {
		iconHandle, _, _ = procLoadIconW.Call(hInstance, 32512)
	}
	cursorHandle, _, _ := procLoadCursorW.Call(0, idcArrow)

	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   syscall.NewCallback(wndProc),
		hInstance:     hInstance,
		hIcon:         iconHandle,
		hCursor:       cursorHandle,
		lpszClassName: className,
		hIconSm:       iconHandle,
	}
	_, _, _ = procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	dpi := currentSystemDPI()
	width := (windowWidthDIP * dpi) / 96
	height := (windowHeightDIP * dpi) / 96
	screenW, _, _ := procGetSystemMetrics.Call(smCxScreen)
	screenH, _, _ := procGetSystemMetrics.Call(smCyScreen)
	posX := (int(screenW) - width) / 2
	posY := (int(screenH) - height) / 2

	hwnd, _, createErr := procCreateWindowExW.Call(
		wsExAppWindow,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(windowTitle)),
		wsPopup|wsMinimizeBox|wsSysMenu,
		uintptr(posX),
		uintptr(posY),
		uintptr(width),
		uintptr(height),
		0,
		0,
		hInstance,
		0,
	)
	if hwnd == 0 {
		return fmt.Errorf("create installer window: %w", createErr)
	}
	app.hwnd = hwnd

	applyWindowChrome(hwnd, app.theme != "light")

	chromium := edge.NewChromium()
	chromium.DataPath = wv2DataDir
	chromium.MessageCallback = func(message string, _ *edge.ICoreWebView2, _ *edge.ICoreWebView2WebMessageReceivedEventArgs) {
		app.handleMessage(message)
	}
	app.chromium = chromium

	if !chromium.Embed(hwnd) {
		_, _, _ = procDestroyWindow.Call(hwnd)
		return errWebViewUnavailable
	}

	if app.theme == "light" {
		chromium.SetBackgroundColour(255, 255, 255, 255)
	} else {
		chromium.SetBackgroundColour(20, 22, 30, 255)
	}

	if settings, err := chromium.GetSettings(); err == nil && settings != nil {
		_ = settings.PutAreDefaultContextMenusEnabled(false)
		_ = settings.PutAreDevToolsEnabled(false)
		_ = settings.PutIsStatusBarEnabled(false)
		_ = settings.PutIsZoomControlEnabled(false)
		_ = settings.PutAreBrowserAcceleratorKeysEnabled(false)
		_ = settings.PutIsBuiltInErrorPageEnabled(false)
	}

	chromium.Resize()
	chromium.NavigateToString(html)
	_ = chromium.Show()

	_, _, _ = procShowWindow.Call(hwnd, swShow)
	_, _, _ = procUpdateWindow.Call(hwnd)

	var msg winMsg
	for {
		ret, _, _ := procGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		_, _, _ = procTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		_, _, _ = procDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}

	return nil
}

// ---------------------------------------------------------------------------
// Native Windows IFileOpenDialog (FOS_PICKFOLDERS)
// ---------------------------------------------------------------------------

var (
	clsidFileOpenDialog = windows.GUID{
		Data1: 0xDC1C5A9C,
		Data2: 0xE88A,
		Data3: 0x4DDE,
		Data4: [8]byte{0xA5, 0xA1, 0x60, 0xF8, 0x2A, 0x20, 0xAE, 0xF7},
	}
	iidIFileOpenDialog = windows.GUID{
		Data1: 0xD57C7288,
		Data2: 0xD4AD,
		Data3: 0x4768,
		Data4: [8]byte{0xBE, 0x02, 0x9D, 0x96, 0x95, 0x32, 0xD9, 0x60},
	}
	iidIShellItem = windows.GUID{
		Data1: 0x43826D1E,
		Data2: 0xE718,
		Data3: 0x42EE,
		Data4: [8]byte{0xBC, 0x55, 0xA1, 0xE2, 0x61, 0xC3, 0x7B, 0xFE},
	}
)

type comObject struct {
	vtbl *comVtbl
}

type comVtbl struct {
	methods [32]uintptr
}

func comRelease(obj *comObject) {
	if obj != nil && obj.vtbl != nil {
		_, _, _ = syscall.SyscallN(obj.vtbl.methods[2], uintptr(unsafe.Pointer(obj)))
	}
}

func pickFolderDialog(ownerHwnd uintptr, initialDir string, locale string) (string, bool) {
	var dialog *comObject
	hr, _, _ := procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidFileOpenDialog)),
		0,
		clsctxInprocServer,
		uintptr(unsafe.Pointer(&iidIFileOpenDialog)),
		uintptr(unsafe.Pointer(&dialog)),
	)
	if int32(hr) < 0 || dialog == nil {
		return "", false
	}
	defer comRelease(dialog)

	var options uint32
	_, _, _ = syscall.SyscallN(dialog.vtbl.methods[10], uintptr(unsafe.Pointer(dialog)), uintptr(unsafe.Pointer(&options)))
	options |= fosPickFolders | fosForceFileSystem | fosPathMustExist
	_, _, _ = syscall.SyscallN(dialog.vtbl.methods[9], uintptr(unsafe.Pointer(dialog)), uintptr(options))

	title := "Select installation folder"
	if locale == "zh" {
		title = "选择安装位置"
	}
	if titlePtr, err := windows.UTF16PtrFromString(title); err == nil {
		_, _, _ = syscall.SyscallN(dialog.vtbl.methods[17], uintptr(unsafe.Pointer(dialog)), uintptr(unsafe.Pointer(titlePtr)))
	}

	if seedDir := existingParentDir(initialDir); seedDir != "" {
		if pathPtr, err := windows.UTF16PtrFromString(seedDir); err == nil {
			var folderItem *comObject
			hrItem, _, _ := procSHCreateItemFromPath.Call(
				uintptr(unsafe.Pointer(pathPtr)),
				0,
				uintptr(unsafe.Pointer(&iidIShellItem)),
				uintptr(unsafe.Pointer(&folderItem)),
			)
			if int32(hrItem) >= 0 && folderItem != nil {
				_, _, _ = syscall.SyscallN(dialog.vtbl.methods[12], uintptr(unsafe.Pointer(dialog)), uintptr(unsafe.Pointer(folderItem)))
				comRelease(folderItem)
			}
		}
	}

	hrShow, _, _ := syscall.SyscallN(dialog.vtbl.methods[3], uintptr(unsafe.Pointer(dialog)), ownerHwnd)
	if int32(hrShow) < 0 {
		return "", false
	}

	var resultItem *comObject
	hrRes, _, _ := syscall.SyscallN(
		dialog.vtbl.methods[20],
		uintptr(unsafe.Pointer(dialog)),
		uintptr(unsafe.Pointer(&resultItem)),
	)
	if int32(hrRes) < 0 || resultItem == nil {
		return "", false
	}
	defer comRelease(resultItem)

	var pathPtr *uint16
	hrName, _, _ := syscall.SyscallN(
		resultItem.vtbl.methods[5],
		uintptr(unsafe.Pointer(resultItem)),
		sigdnFileSysPath,
		uintptr(unsafe.Pointer(&pathPtr)),
	)
	if int32(hrName) < 0 || pathPtr == nil {
		return "", false
	}
	defer procCoTaskMemFree.Call(uintptr(unsafe.Pointer(pathPtr)))

	return windows.UTF16PtrToString(pathPtr), true
}

func existingParentDir(candidate string) string {
	dir := strings.TrimSpace(candidate)
	for dir != "" {
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
	return ""
}
