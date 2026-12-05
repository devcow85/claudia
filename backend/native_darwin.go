//go:build darwin

package main

// Native macOS window (NSWindow + WKWebView) via the Objective-C runtime.
// Pure Go (purego) — no cgo, no Chrome, no browser chrome or password prompts.

import (
	"encoding/json"
	"log"
	"runtime"
	"structs"
	"sync/atomic"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

func init() {
	// Cocoa must run on the main OS thread.
	runtime.LockOSThread()
}

type nsPoint struct {
	_    structs.HostLayout
	X, Y float64
}
type nsSize struct {
	_    structs.HostLayout
	W, H float64
}
type nsRect struct {
	_      structs.HostLayout
	Origin nsPoint
	Size   nsSize
}

var sel = objc.RegisterName

var mainWin objc.ID

// Drag region for the merged title bar: the top `H` points of the web view move the
// window, except the interactive rectangles the page reports (buttons, pills).
type dragInfo struct {
	H  float64      `json:"h"`
	No [][4]float64 `json:"no"`
}

var dragRegion atomic.Pointer[dragInfo]

func setDragRegion(js string) {
	var d dragInfo
	if json.Unmarshal([]byte(js), &d) == nil {
		dragRegion.Store(&d)
	}
}

func inDragRegion(view, ev objc.ID) bool {
	d := dragRegion.Load()
	if d == nil || d.H <= 0 {
		return false
	}
	p := objc.Send[nsPoint](ev, sel("locationInWindow"))
	fr := objc.Send[nsRect](view, sel("frame"))
	x, y := p.X, fr.Size.H-p.Y      // page coordinates (top-left origin)
	if y < 0 || y > d.H || x < 76 { // left 76pt: the traffic-light buttons
		return false
	}
	for _, r := range d.No {
		if x >= r[0] && x <= r[0]+r[2] && y >= r[1] && y <= r[1]+r[3] {
			return false
		}
	}
	return true
}

var (
	webkitMouseDown uintptr // WKWebView's own -mouseDown: implementation
	dragDisabled    atomic.Bool
)

// a WKWebView that lets the title-bar strip drag / zoom the window like a native title bar
func registerWebViewClass() (objc.Class, error) {
	lib, err := purego.Dlopen("/usr/lib/libobjc.A.dylib", purego.RTLD_GLOBAL|purego.RTLD_LAZY)
	if err != nil {
		return 0, err
	}
	var getImp func(cls objc.Class, s objc.SEL) uintptr
	purego.RegisterLibFunc(&getImp, lib, "class_getMethodImplementation")
	webkitMouseDown = getImp(objc.GetClass("WKWebView"), sel("mouseDown:"))
	if webkitMouseDown == 0 {
		return 0, errNoImp
	}
	return objc.RegisterClass("SkyfoldWebView", objc.GetClass("WKWebView"), nil, nil, []objc.MethodDef{
		{Cmd: sel("mouseDown:"), Fn: func(self objc.ID, cmd objc.SEL, ev objc.ID) {
			handled := false
			func() {
				defer func() {
					if r := recover(); r != nil {
						log.Printf("native: title-bar drag disabled after error: %v", r)
						dragDisabled.Store(true)
					}
				}()
				if dragDisabled.Load() || !inDragRegion(self, ev) {
					return
				}
				win := self.Send(sel("window"))
				if objc.Send[int64](ev, sel("clickCount")) >= 2 {
					win.Send(sel("performZoom:"), objc.ID(0))
				} else {
					win.Send(sel("performWindowDragWithEvent:"), ev)
				}
				handled = true
			}()
			if !handled {
				// call WebKit's original handler directly (normal clicks, text selection, …)
				purego.SyscallN(webkitMouseDown, uintptr(self), uintptr(cmd), uintptr(ev))
			}
		}},
	})
}

type nativeErr string

func (e nativeErr) Error() string { return string(e) }

const errNoImp = nativeErr("WKWebView mouseDown: not found")

// setNativeTitle updates the window title from any goroutine (applied on the main thread).
func setNativeTitle(t string) {
	if mainWin == 0 {
		return
	}
	str := cls("NSString").Send(sel("alloc")).Send(sel("initWithUTF8String:"), t)
	mainWin.Send(sel("performSelectorOnMainThread:withObject:waitUntilDone:"), sel("setTitle:"), str, false)
}

func cls(name string) objc.ID { return objc.ID(objc.GetClass(name)) }

func nsstr(s string) objc.ID {
	return cls("NSString").Send(sel("stringWithUTF8String:"), s)
}

func addMenuItem(menu objc.ID, title, action, key string, mask uint64) objc.ID {
	item := menu.Send(sel("addItemWithTitle:action:keyEquivalent:"), nsstr(title), sel(action), nsstr(key))
	if mask != 0 {
		item.Send(sel("setKeyEquivalentModifierMask:"), mask)
	}
	return item
}

const (
	maskCmd   = 1 << 20
	maskShift = 1 << 17
	maskAlt   = 1 << 19
	maskCtrl  = 1 << 18
)

// confirmDiscard shows a native alert when there are unsaved files. Returns true to proceed.
func confirmDiscard() bool {
	n := dirtyCount.Load()
	if n <= 0 {
		return true
	}
	alert := cls("NSAlert").Send(sel("new"))
	alert.Send(sel("setMessageText:"), nsstr("You have unsaved files"))
	alert.Send(sel("setInformativeText:"), nsstr("Your unsaved changes will be lost if you close."))
	alert.Send(sel("addButtonWithTitle:"), nsstr("Cancel"))
	alert.Send(sel("addButtonWithTitle:"), nsstr("Close Without Saving"))
	resp := objc.Send[int](alert, sel("runModal"))
	return resp == 1001 // second button
}

func buildMenu(app objc.ID) {
	bar := cls("NSMenu").Send(sel("new"))

	appItem := cls("NSMenuItem").Send(sel("new"))
	bar.Send(sel("addItem:"), appItem)
	appMenu := cls("NSMenu").Send(sel("new"))
	addMenuItem(appMenu, "About Claudia", "orderFrontStandardAboutPanel:", "", 0)
	appMenu.Send(sel("addItem:"), cls("NSMenuItem").Send(sel("separatorItem")))
	addMenuItem(appMenu, "Hide Claudia", "hide:", "h", 0)
	addMenuItem(appMenu, "Hide Others", "hideOtherApplications:", "h", maskCmd|maskAlt)
	appMenu.Send(sel("addItem:"), cls("NSMenuItem").Send(sel("separatorItem")))
	addMenuItem(appMenu, "Quit Claudia", "terminate:", "q", 0)
	appItem.Send(sel("setSubmenu:"), appMenu)

	// Edit menu: required for copy / paste / undo to work inside the web view.
	editItem := cls("NSMenuItem").Send(sel("new"))
	bar.Send(sel("addItem:"), editItem)
	editMenu := cls("NSMenu").Send(sel("alloc")).Send(sel("initWithTitle:"), nsstr("Edit"))
	addMenuItem(editMenu, "Undo", "undo:", "z", 0)
	addMenuItem(editMenu, "Redo", "redo:", "z", maskCmd|maskShift)
	editMenu.Send(sel("addItem:"), cls("NSMenuItem").Send(sel("separatorItem")))
	addMenuItem(editMenu, "Cut", "cut:", "x", 0)
	addMenuItem(editMenu, "Copy", "copy:", "c", 0)
	addMenuItem(editMenu, "Paste", "paste:", "v", 0)
	addMenuItem(editMenu, "Select All", "selectAll:", "a", 0)
	editItem.Send(sel("setSubmenu:"), editMenu)

	winItem := cls("NSMenuItem").Send(sel("new"))
	bar.Send(sel("addItem:"), winItem)
	winMenu := cls("NSMenu").Send(sel("alloc")).Send(sel("initWithTitle:"), nsstr("Window"))
	addMenuItem(winMenu, "Minimize", "performMiniaturize:", "m", 0)
	addMenuItem(winMenu, "Zoom", "performZoom:", "", 0)
	addMenuItem(winMenu, "Enter Full Screen", "toggleFullScreen:", "f", maskCmd|maskCtrl)
	winItem.Send(sel("setSubmenu:"), winMenu)
	app.Send(sel("setWindowsMenu:"), winMenu)

	app.Send(sel("setMainMenu:"), bar)
}

func registerDelegates() (appDel, winDel, uiDel objc.ID, err error) {
	proto := func(name string) []*objc.Protocol {
		if p := objc.GetProtocol(name); p != nil {
			return []*objc.Protocol{p}
		}
		return nil
	}
	appCls, err := objc.RegisterClass("SkyfoldAppDelegate", objc.GetClass("NSObject"), proto("NSApplicationDelegate"), nil, []objc.MethodDef{
		{Cmd: sel("applicationShouldTerminateAfterLastWindowClosed:"), Fn: func(self objc.ID, _ objc.SEL, _ objc.ID) bool { return true }},
		{Cmd: sel("applicationShouldTerminate:"), Fn: func(self objc.ID, _ objc.SEL, _ objc.ID) uintptr {
			if confirmDiscard() {
				closeAll()
				return 1 // NSTerminateNow
			}
			return 0 // NSTerminateCancel
		}},
	})
	if err != nil {
		return
	}
	winCls, err := objc.RegisterClass("SkyfoldWindowDelegate", objc.GetClass("NSObject"), proto("NSWindowDelegate"), nil, []objc.MethodDef{
		{Cmd: sel("windowShouldClose:"), Fn: func(self objc.ID, _ objc.SEL, _ objc.ID) bool {
			if confirmDiscard() {
				dirtyCount.Store(0) // don't ask twice on the terminate that follows
				return true
			}
			return false
		}},
	})
	if err != nil {
		return
	}
	// window.open(...) / target=_blank -> open in the default browser
	uiCls, err := objc.RegisterClass("SkyfoldUIDelegate", objc.GetClass("NSObject"), proto("WKUIDelegate"), nil, []objc.MethodDef{
		{Cmd: sel("webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:"),
			Fn: func(self objc.ID, _ objc.SEL, wv, cfg, action, features objc.ID) objc.ID {
				req := action.Send(sel("request"))
				if req != 0 {
					if u := req.Send(sel("URL")); u != 0 {
						cls("NSWorkspace").Send(sel("sharedWorkspace")).Send(sel("openURL:"), u)
					}
				}
				return 0
			}},
	})
	if err != nil {
		return
	}
	return objc.ID(appCls).Send(sel("new")), objc.ID(winCls).Send(sel("new")), objc.ID(uiCls).Send(sel("new")), nil
}

// runNativeWindow blocks running the Cocoa event loop. Returns false if it could not start.
func runNativeWindow(url string) bool {
	if _, err := purego.Dlopen("/System/Library/Frameworks/Cocoa.framework/Cocoa", purego.RTLD_GLOBAL|purego.RTLD_LAZY); err != nil {
		log.Printf("native: Cocoa: %v", err)
		return false
	}
	if _, err := purego.Dlopen("/System/Library/Frameworks/WebKit.framework/WebKit", purego.RTLD_GLOBAL|purego.RTLD_LAZY); err != nil {
		log.Printf("native: WebKit: %v", err)
		return false
	}
	if objc.GetClass("WKWebView") == 0 {
		log.Printf("native: WKWebView not available")
		return false
	}
	nativeMode = true

	app := cls("NSApplication").Send(sel("sharedApplication"))
	app.Send(sel("setActivationPolicy:"), 0) // regular app: Dock icon + menu bar
	appDel, winDel, uiDel, err := registerDelegates()
	if err != nil {
		log.Printf("native: delegates: %v", err)
		return false
	}
	app.Send(sel("setDelegate:"), appDel)
	buildMenu(app)

	const styleMask = 1 | 2 | 4 | 8 | 1<<15 // titled | closable | miniaturizable | resizable | fullSizeContentView
	win := cls("NSWindow").Send(sel("alloc")).Send(sel("initWithContentRect:styleMask:backing:defer:"),
		nsRect{Size: nsSize{W: 1280, H: 820}}, uint64(styleMask), uint64(2), false)
	win.Send(sel("setTitle:"), nsstr(""))
	win.Send(sel("setTitlebarAppearsTransparent:"), true) // our page draws the title bar row
	win.Send(sel("setTitleVisibility:"), 1)               // NSWindowTitleHidden
	// an empty compact toolbar makes the title bar row taller, traffic lights centred in it
	if tb := cls("NSToolbar").Send(sel("alloc")).Send(sel("initWithIdentifier:"), nsstr("skyfold")); tb != 0 {
		win.Send(sel("setToolbar:"), tb)
		if objc.Send[bool](win, sel("respondsToSelector:"), sel("setToolbarStyle:")) {
			win.Send(sel("setToolbarStyle:"), 4) // NSWindowToolbarStyleUnifiedCompact
		}
	}
	win.Send(sel("setReleasedWhenClosed:"), false)
	win.Send(sel("setDelegate:"), winDel)
	if dark := cls("NSAppearance").Send(sel("appearanceNamed:"), nsstr("NSAppearanceNameDarkAqua")); dark != 0 {
		win.Send(sel("setAppearance:"), dark)
	}
	win.Send(sel("setBackgroundColor:"), cls("NSColor").Send(sel("colorWithSRGBRed:green:blue:alpha:"), 0.059, 0.059, 0.063, 1.0))
	win.Send(sel("center"))
	win.Send(sel("setFrameAutosaveName:"), nsstr("SkyfoldMainWindow")) // remembers size/position

	cfg := cls("WKWebViewConfiguration").Send(sel("new"))
	wvClass := objc.GetClass("WKWebView")
	if c, err := registerWebViewClass(); err == nil {
		wvClass = c
	} else {
		log.Printf("native: webview subclass: %v", err)
	}
	wv := objc.ID(wvClass).Send(sel("alloc")).Send(sel("initWithFrame:configuration:"), nsRect{}, cfg)
	wv.Send(sel("setUIDelegate:"), uiDel)
	// no white flash while loading
	wv.Send(sel("setValue:forKey:"), cls("NSNumber").Send(sel("numberWithBool:"), false), nsstr("drawsBackground"))
	if objc.Send[bool](wv, sel("respondsToSelector:"), sel("setInspectable:")) {
		wv.Send(sel("setInspectable:"), true) // right-click > Inspect Element, for debugging
	}
	win.Send(sel("setContentView:"), wv)

	nsurl := cls("NSURL").Send(sel("URLWithString:"), nsstr(url))
	wv.Send(sel("loadRequest:"), cls("NSURLRequest").Send(sel("requestWithURL:"), nsurl))

	mainWin = win
	win.Send(sel("makeKeyAndOrderFront:"), objc.ID(0))
	win.Send(sel("makeFirstResponder:"), wv)
	app.Send(sel("activateIgnoringOtherApps:"), true)
	log.Printf("native window opened")
	app.Send(sel("run"))
	return true
}
