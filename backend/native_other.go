//go:build !darwin

package main

func runNativeWindow(url string) bool { return false }

func setNativeTitle(t string) {}

func setDragRegion(js string) {}
