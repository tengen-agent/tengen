package server

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"tengen-ssh-helper/internal/protocol"
)

func TestKillKeepsWrapperUntilTermResistantChildrenAreGone(t *testing.T) {
	for _, tc := range []struct {
		name, command string
		wantCode      int
	}{
		{"ignore", `trap '' TERM; echo $$ > child.pid; exec sleep 30`, -1},
		{"grandchild", `sh -c 'trap "" TERM; echo $$ > child.pid; exec sleep 30' & wait`, -1},
		{"graceful", `trap 'exit 37' TERM; echo $$ > child.pid; sleep 30; exit 1`, 37},
	} {
		t.Run(tc.name, func(t *testing.T) {
			useShellAsLoginShell(t)
			workDir := t.TempDir()
			c := startServer(t, t.TempDir())
			var started taskStatus
			c.mustCall("proc.spawn", spawnParams{Cwd: workDir, Command: tc.command}, &started)
			var child int
			waitFor(t, func() bool {
				data, err := os.ReadFile(filepath.Join(workDir, "child.pid"))
				if err != nil || !strings.HasSuffix(string(data), "\n") {
					return false
				}
				child, err = strconv.Atoi(strings.TrimSpace(string(data)))
				return err == nil && child > 1
			})
			if pgid, err := syscall.Getpgid(child); err != nil || pgid != started.Pid || child == started.Pid {
				t.Fatalf("expected a live member of the test group, got pgid=%d: %v", pgid, err)
			}
			p := taskIDParams{ID: started.ID}
			var killed taskStatus
			c.mustCall("proc.kill", p, &killed)
			// Never send a cleanup signal to a numeric PID: after exit it may
			// belong to someone else. All fixture commands are time bounded.
			waitFor(t, func() bool { return syscall.Kill(child, 0) == syscall.ESRCH })
			waitFor(t, func() bool { return probeGroup(started.Pid) == syscall.ESRCH })
			if tc.wantCode >= 0 && (killed.State != stateExited || killed.ExitCode == nil || *killed.ExitCode != tc.wantCode) {
				t.Fatalf("lost user TERM handler status: %+v", killed)
			}
			if tc.name == "ignore" && (killed.State != stateUnverifiable || killed.ExitCode != nil) {
				t.Fatalf("forced kill without a receipt: %+v", killed)
			}
			c.mustCall("proc.remove", p, nil)
		})
	}
}

func TestDarwinWrapperArgv(t *testing.T) {
	exit := "/workspace with spaces/tasks/abcdef0123456789/exit"
	args := "/bin/sh -c " + wrapperScript + " tengen-task echo ready " + exit
	for _, tc := range []struct {
		name, argv string
		want       bool
	}{
		{"current", args + "\n", true},
		{"escaped line breaks", strings.ReplaceAll(args, "\n", `\n`), true},
		{"old wrapper", "/bin/sh -c " + args[strings.Index(args, "case "):], true},
		{"truncated", strings.TrimSuffix(args, "exit"), false},
		{"other task", strings.Replace(args, "abcdef0123456789", "0000000000000000", 1), false},
		{"not a wrapper", "/bin/sh -c echo tengen-task work " + exit, false},
		{"path embedded", args + " extra", false},
		{"not a shell", "/bin/echo " + args, false},
		{"empty", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if matchesWrapperArgv(tc.argv, exit) != tc.want {
				t.Fatal("unexpected wrapper identity decision")
			}
		})
	}
}

func TestReusedGroupLeaderWithoutExitIsNotTheWrapper(t *testing.T) {
	dir := t.TempDir()
	child := exec.Command("/bin/sleep", "20")
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		// Keep this child unreaped until cleanup so its PID cannot be reused.
		_ = child.Process.Kill()
		_ = child.Wait()
	}()
	if probeGroup(child.Process.Pid) != nil || wrapperActive(dir, child.Process.Pid) {
		t.Fatal("a live unrelated group leader without a receipt is not a task wrapper")
	}
}

func TestExitRequiresEvidenceAndAnEmptyGroup(t *testing.T) {
	for _, tc := range []struct {
		name, exit, state string
		pid               int
	}{
		{"nonzero", "7", stateExited, 2147483000},
		{"invalid exit", "-1", stateUnverifiable, 2147483000},
		{"no exit", "", stateUnverifiable, 2147483000},
		{"invalid pid", "0", stateUnverifiable, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := &Server{stateDir: t.TempDir()}
			meta := taskMeta{ID: "abcdef0123456789", Pid: tc.pid}
			dir := filepath.Join(s.tasksDir(), meta.ID)
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := writeJSONAtomic(filepath.Join(dir, "meta.json"), meta); err != nil {
				t.Fatal(err)
			}
			if tc.exit != "" {
				if err := os.WriteFile(filepath.Join(dir, "exit"), []byte(tc.exit), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			view := s.statusOf(meta)
			if view.State != tc.state || tc.state == stateExited && (view.ExitCode == nil || *view.ExitCode != 7) || tc.state != stateExited && view.ExitCode != nil {
				t.Fatalf("unexpected exit evidence: %+v", view)
			}
			_, err := s.procRemove(taskIDParams{ID: meta.ID})
			if tc.pid == 0 && (err == nil || err.Code != protocol.CodeConflict) || tc.pid != 0 && err != nil {
				t.Fatalf("unexpected removal result: %v", err)
			}
		})
	}
}

// 模拟旧 wrapper 已写入退出码而组号已被其他进程复用。
func TestWrapperExitDoesNotFinishAnActiveGroup(t *testing.T) {
	s := &Server{stateDir: t.TempDir()}
	p := taskIDParams{ID: "abcdef0123456789"}
	dir, err := s.taskDir(p.ID)
	if err != nil {
		t.Fatal(err)
	}
	if e := os.MkdirAll(dir, 0o700); e != nil {
		t.Fatal(e)
	}
	// 当前测试进程不需要是组长，且不能向它所在的组发送任何信号。
	meta := taskMeta{ID: p.ID, Pid: syscall.Getpgrp(), StartedMs: 1}
	if e := writeJSONAtomic(filepath.Join(dir, "meta.json"), meta); e != nil {
		t.Fatal(e)
	}
	for name, data := range map[string]string{"exit": "0", "output.log": "last"} {
		if e := os.WriteFile(filepath.Join(dir, name), []byte(data), 0o600); e != nil {
			t.Fatal(e)
		}
	}
	status := s.statusOf(meta)
	if status.State != stateUnverifiable || status.ExitCode != nil {
		t.Errorf("unrelated group must not confirm wrapper exit: %+v", status)
	}
	read, e := s.procRead(procReadParams{ID: p.ID})
	if e != nil {
		t.Fatal(e)
	}
	chunk := read.(map[string]any)
	if chunk["data"] != "last" || chunk["status"].(taskStatus).State != stateUnverifiable {
		t.Errorf("unverified group lost output or reported completion: %+v", chunk)
	}
	if _, e := s.procRemove(p); e == nil || e.Code != protocol.CodeConflict {
		t.Errorf("must keep the only record while the group is unverified: %v", e)
	}
}
