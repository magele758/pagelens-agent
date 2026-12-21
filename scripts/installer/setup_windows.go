// Build separately from host_windows.go, after creating payload.zip.
package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

//go:embed payload.zip
var payload []byte

func dialog(text string, flags uintptr) uintptr {
	title, _ := syscall.UTF16PtrFromString("跨境助手 · PageLens")
	msg, _ := syscall.UTF16PtrFromString(text)
	result, _, _ := syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(0, uintptr(unsafe.Pointer(msg)), uintptr(unsafe.Pointer(title)), flags)
	return result
}

func install() error {
	base, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	root := filepath.Join(base, "PageLens", "Helper")
	if err = os.MkdirAll(root, 0700); err != nil {
		return err
	}
	// Never overwrite a live Node executable. A new registration switches versions.
	dir, err := os.MkdirTemp(root, "app-")
	if err != nil {
		return err
	}
	archive, err := zip.NewReader(bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		return err
	}
	for _, entry := range archive.File {
		if entry.FileInfo().IsDir() {
			continue
		}
		name, err := filepath.Localize(entry.Name)
		if err != nil {
			return err
		}
		dest := filepath.Join(dir, name)
		if err = os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			return err
		}
		src, err := entry.Open()
		if err != nil {
			return err
		}
		data, err := io.ReadAll(src)
		src.Close()
		if err != nil {
			return err
		}
		if err = os.WriteFile(dest, data, 0600); err != nil {
			return err
		}
	}
	cmd := exec.Command(filepath.Join(dir, "node.exe"), filepath.Join(dir, "configure.mjs"))
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w\n%.500s", err, out)
	}
	if bytes.Contains(out, []byte("PAGELENS_MANUAL_SETUP")) {
		dialog("本机助手已安装。部分引导窗口未能打开。\n\n请在 Chrome 地址栏输入 chrome://extensions/，或在 Brave 输入 brave://extensions/。开启开发者模式，选择“加载已解压的扩展程序”，并选择以下目录。\n\n"+filepath.Join(root, "extension")+"\n\n已加载此目录的用户点“重新加载”即可。", 0x40)
	}
	return nil
}

func main() {
	if dialog("将为当前用户安装或更新本机助手和浏览器中继，并在登录时启动中继。插件需要在浏览器中确认加载。\n\n继续安装？", 0x24) != 6 {
		return
	}
	if err := install(); err != nil {
		dialog("安装未完成，请检查后重试。\n"+err.Error(), 0x10)
		os.Exit(1)
	}
}
