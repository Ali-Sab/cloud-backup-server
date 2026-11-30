//go:build unix

package main

import "syscall"

// setUmask makes new files and directories owner-only.
func setUmask() { syscall.Umask(0o077) }
