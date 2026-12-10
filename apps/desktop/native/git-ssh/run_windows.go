package main

import (
	"os/exec"
	"strings"
	"syscall"
	"unsafe"
)

func configure(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
}

var queryProcessImage = syscall.NewLazyDLL("kernel32.dll").NewProc("QueryFullProcessImageNameW")

func processImage(pid uint32) string {
	const queryLimitedInformation = 0x1000
	handle, err := syscall.OpenProcess(queryLimitedInformation, false, pid)
	if err != nil {
		return ""
	}
	defer syscall.CloseHandle(handle)
	var buffer [32768]uint16
	size := uint32(len(buffer))
	ok, _, _ := queryProcessImage.Call(uintptr(handle), 0, uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(&size)))
	if ok == 0 {
		return ""
	}
	return syscall.UTF16ToString(buffer[:size])
}

// MSYS ssh executes askpass from a fork of itself. A different executable
// (shell, native ssh, ProxyCommand) is not evidence of that fork relationship.
func forkParent(parent int) int {
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return 0
	}
	defer syscall.CloseHandle(snapshot)
	var entry syscall.ProcessEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	for err = syscall.Process32First(snapshot, &entry); err == nil; err = syscall.Process32Next(snapshot, &entry) {
		if entry.ProcessID != uint32(parent) {
			continue
		}
		image := processImage(entry.ProcessID)
		if image != "" && strings.EqualFold(image, processImage(entry.ParentProcessID)) {
			return int(entry.ParentProcessID)
		}
		return 0
	}
	return 0
}
