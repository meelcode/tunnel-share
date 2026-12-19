// conpty-helper runs a console program inside a Windows pseudo console so
// Picocrypt can read a password from a terminal without placing it on a
// command line or in the environment. stdin of the helper is forwarded to the
// pseudo console (LF is translated to CR for console input), and console
// output is forwarded to stdout.
package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"unsafe"
)

const (
	extendedStartupInfoPresent       = 0x00080000
	procThreadAttributePseudoConsole = 0x00020016
	handleFlagInherit                = 0x00000001
	infinite                         = 0xFFFFFFFF
)

var (
	kernel32 = syscall.NewLazyDLL("kernel32.dll")

	procCreatePseudoConsole           = kernel32.NewProc("CreatePseudoConsole")
	procClosePseudoConsole            = kernel32.NewProc("ClosePseudoConsole")
	procCreatePipe                    = kernel32.NewProc("CreatePipe")
	procSetHandleInformation          = kernel32.NewProc("SetHandleInformation")
	procInitializeProcThreadAttrList  = kernel32.NewProc("InitializeProcThreadAttributeList")
	procUpdateProcThreadAttribute     = kernel32.NewProc("UpdateProcThreadAttribute")
	procDeleteProcThreadAttributeList = kernel32.NewProc("DeleteProcThreadAttributeList")
	procWaitForSingleObject           = kernel32.NewProc("WaitForSingleObject")
	procGetExitCodeProcess            = kernel32.NewProc("GetExitCodeProcess")
	procCloseHandle                   = kernel32.NewProc("CloseHandle")
	procTerminateProcess              = kernel32.NewProc("TerminateProcess")
)

type securityAttributes struct {
	Length             uint32
	SecurityDescriptor uintptr
	InheritHandle      int32
}

type startupInfoEx struct {
	StartupInfo   syscall.StartupInfo
	AttributeList uintptr
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: conpty-helper <program> [args...]")
		os.Exit(2)
	}
	program, err := exec.LookPath(os.Args[1])
	if err != nil {
		fail("find program", err)
	}
	commandLine := buildCommandLine(append([]string{program}, os.Args[2:]...))

	var inRead, inWrite, outRead, outWrite syscall.Handle
	sa := securityAttributes{Length: uint32(unsafe.Sizeof(securityAttributes{})), InheritHandle: 1}
	if err := createPipe(&inRead, &inWrite, &sa); err != nil {
		fail("create input pipe", err)
	}
	if err := createPipe(&outRead, &outWrite, &sa); err != nil {
		fail("create output pipe", err)
	}
	// Only the ends held by the pseudoconsole need to be inheritable.
	mustSetHandleInfo(inWrite, handleFlagInherit, 0)
	mustSetHandleInfo(outRead, handleFlagInherit, 0)

	hPC := new(uintptr)
	coord := uintptr(120) | uintptr(40)<<16
	hr, _, _ := procCreatePseudoConsole.Call(coord, uintptr(inRead), uintptr(outWrite), 0, uintptr(unsafe.Pointer(hPC)))
	if hr != 0 {
		fail("CreatePseudoConsole", fmt.Errorf("HRESULT 0x%x", hr))
	}

	var attrSize uintptr
	procInitializeProcThreadAttrList.Call(0, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	if attrSize == 0 {
		fail("InitializeProcThreadAttributeList", fmt.Errorf("no attribute size"))
	}
	attrBuffer := make([]byte, attrSize)
	attrList := uintptr(unsafe.Pointer(&attrBuffer[0]))
	r, _, e := procInitializeProcThreadAttrList.Call(attrList, 1, 0, uintptr(unsafe.Pointer(&attrSize)))
	if r == 0 {
		fail("InitializeProcThreadAttributeList", e)
	}

	cmdPtr, err := syscall.UTF16PtrFromString(commandLine)
	if err != nil {
		fail("encode command line", err)
	}
	si := startupInfoEx{}
	si.StartupInfo.Cb = uint32(unsafe.Sizeof(si))
	si.StartupInfo.Flags = 0x00000100 // STARTF_USESTDHANDLES with null handles: inherit none from helper
	si.AttributeList = attrList
	r, _, e = procUpdateProcThreadAttribute.Call(
		attrList,
		0,
		procThreadAttributePseudoConsole,
		*hPC,
		unsafe.Sizeof(*hPC),
		0,
		0,
	)
	if r == 0 {
		fail("UpdateProcThreadAttribute", e)
	}

	var pi syscall.ProcessInformation
	// Keep the attribute buffer and HPCON stable until CreateProcess returns.
	err = syscall.CreateProcess(nil, cmdPtr, nil, nil, false, extendedStartupInfoPresent, nil, nil, &si.StartupInfo, &pi)
	runtime.KeepAlive(attrBuffer)
	runtime.KeepAlive(hPC)
	runtime.KeepAlive(&si)
	procDeleteProcThreadAttributeList.Call(attrList)
	if err != nil {
		fail("CreateProcessW", err)
	}
	// The pseudoconsole owns its references after CreateProcess; release ours.
	closeHandles(inRead, outWrite)
	procCloseHandle.Call(uintptr(pi.Thread))

	inFile := os.NewFile(uintptr(inWrite), "conpty-in")
	outFile := os.NewFile(uintptr(outRead), "conpty-out")
	outputDone := make(chan struct{})
	go forwardInput(inFile, pi.Process)
	go func() {
		_, _ = io.Copy(os.Stdout, outFile)
		close(outputDone)
	}()

	procWaitForSingleObject.Call(uintptr(pi.Process), infinite)
	var exitCode uint32
	procGetExitCodeProcess.Call(uintptr(pi.Process), uintptr(unsafe.Pointer(&exitCode)))
	procClosePseudoConsole.Call(*hPC)
	_ = inFile.Close()
	<-outputDone
	_ = outFile.Close()
	procCloseHandle.Call(uintptr(pi.Process))
	os.Exit(int(exitCode))
}

func forwardInput(in *os.File, child syscall.Handle) {
	buf := make([]byte, 1024)
	for {
		n, err := os.Stdin.Read(buf)
		if n > 0 {
			// ConPTY input expects carriage returns for Enter. Picocrypt's
			// prompts receive one password line from the parent process.
			out := make([]byte, 0, n)
			for _, b := range buf[:n] {
				if b == '\n' {
					out = append(out, '\r')
				} else {
					out = append(out, b)
				}
			}
			if _, werr := in.Write(out); werr != nil {
				return
			}
		}
		if err != nil {
			// Parent closed stdin; stop the child so it cannot linger.
			procTerminateProcess.Call(uintptr(child), 1)
			return
		}
	}
}

func createPipe(read, write *syscall.Handle, sa *securityAttributes) error {
	r, _, e := procCreatePipe.Call(uintptr(unsafe.Pointer(read)), uintptr(unsafe.Pointer(write)), uintptr(unsafe.Pointer(sa)), 0)
	if r == 0 {
		return e
	}
	return nil
}

func mustSetHandleInfo(handle syscall.Handle, mask, flags uint32) {
	procSetHandleInformation.Call(uintptr(handle), uintptr(mask), uintptr(flags))
}

func closeHandles(handles ...syscall.Handle) {
	for _, h := range handles {
		if h != 0 && h != syscall.InvalidHandle {
			procCloseHandle.Call(uintptr(h))
		}
	}
}

func fail(what string, err error) {
	fmt.Fprintf(os.Stderr, "conpty-helper: %s: %v\n", what, err)
	os.Exit(1)
}

func buildCommandLine(args []string) string {
	quoted := make([]string, len(args))
	for i, arg := range args {
		quoted[i] = quoteArg(arg)
	}
	return strings.Join(quoted, " ")
}

func quoteArg(arg string) string {
	if arg == "" {
		return `""`
	}
	if !strings.ContainsAny(arg, " \t\n\v\"") {
		return arg
	}
	var b strings.Builder
	b.WriteByte('"')
	backslashes := 0
	for _, r := range arg {
		switch r {
		case '\\':
			backslashes++
		case '"':
			b.WriteString(strings.Repeat(`\`, backslashes*2+1))
			b.WriteByte('"')
			backslashes = 0
		default:
			if backslashes > 0 {
				b.WriteString(strings.Repeat(`\`, backslashes))
				backslashes = 0
			}
			b.WriteRune(r)
		}
	}
	if backslashes > 0 {
		b.WriteString(strings.Repeat(`\`, backslashes*2))
	}
	b.WriteByte('"')
	return b.String()
}
