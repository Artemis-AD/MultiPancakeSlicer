//go:build !unix

package main

import "os/exec"

func configureLiveProcess(cmd *exec.Cmd) {}

func processMemory(pid int) int64 { return 0 }
