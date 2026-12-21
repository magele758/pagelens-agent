// Native Messaging needs a real executable that forwards Chrome's stdio.
package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func main() {
	exe, err := os.Executable()
	if err != nil || len(os.Args) < 2 {
		os.Exit(1)
	}
	dir := filepath.Dir(exe)
	args := []string{filepath.Join(dir, "native", "pagelens-host.mjs"), os.Args[1]}
	if os.Args[1] == "--relay" {
		args = []string{filepath.Join(dir, "native", "relay-daemon.mjs"), "--allowed-extension-id", extensionID}
	} else if os.Args[1] != "chrome-extension://"+extensionID+"/" {
		os.Exit(1)
	}
	cmd := exec.Command(filepath.Join(dir, "node.exe"), args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if os.Args[1] != "--relay" {
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	}
	if cmd.Run() != nil {
		os.Exit(1)
	}
}

var extensionID string
