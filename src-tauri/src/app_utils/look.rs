// Dev builds only: lets `npm run look` see and drive Toast's own window, never the rest of the Mac
use base64::Engine;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSBitmapImageFileType, NSBitmapImageRep, NSEvent, NSEventModifierFlags, NSEventType, NSImage,
    NSView, NSWindow,
};
use objc2_core_graphics::{CGEvent, CGScrollEventUnit};
use objc2_foundation::{NSDictionary, NSError, NSPoint, NSProcessInfo, NSRange, NSString};
use objc2_web_kit::WKWebView;
use serde::Deserialize;
use std::sync::mpsc;
use std::time::Duration;
use tauri::WebviewWindow;

#[derive(Deserialize)]
pub struct Step {
    kind: String,
    #[serde(default)]
    x: f64,
    #[serde(default)]
    y: f64,
    #[serde(default)]
    clicks: isize,
    #[serde(default)]
    chars: String,
    #[serde(default)]
    code: u16,
    #[serde(default)]
    mods: Vec<String>,
    #[serde(default)]
    dx: i32,
    #[serde(default)]
    dy: i32,
}

// Runs on the main thread and hands the result back to the waiting command
async fn on_webview<T: Send + 'static>(
    window: &WebviewWindow,
    f: impl FnOnce(&WKWebView, &NSWindow, mpsc::Sender<Result<T, String>>) + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = mpsc::channel();
    window
        .with_webview(move |wv| {
            let view = unsafe { &*(wv.inner() as *const WKWebView) };
            let win = unsafe { &*(wv.ns_window() as *const NSWindow) };
            f(view, win, tx);
        })
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(Duration::from_secs(15))
            .map_err(|_| "the webview never answered".to_string())?
    })
    .await
    .map_err(|e| e.to_string())?
}

fn flags(mods: &[String]) -> NSEventModifierFlags {
    let mut f = NSEventModifierFlags::empty();
    for m in mods {
        f |= match m.as_str() {
            "cmd" => NSEventModifierFlags::Command,
            "shift" => NSEventModifierFlags::Shift,
            "alt" | "option" => NSEventModifierFlags::Option,
            "ctrl" => NSEventModifierFlags::Control,
            _ => NSEventModifierFlags::empty(),
        };
    }
    f
}

fn send(view: &WKWebView, win: &NSWindow, s: &Step) -> Result<(), String> {
    let at = view.convertPoint_toView(NSPoint::new(s.x, s.y), None::<&NSView>);
    let time = NSProcessInfo::processInfo().systemUptime();
    let num = win.windowNumber();
    let mods = flags(&s.mods);
    let mouse = |t: NSEventType| {
        NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            t, at, mods, time, num, None, 0, s.clicks.max(1), 1.0,
        )
        .ok_or_else(|| format!("could not make a {} event", s.kind))
    };
    let key = |t: NSEventType| {
        let chars = NSString::from_str(&s.chars);
        NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
            t, at, mods, time, num, None, &chars, &chars, false, s.code,
        )
        .ok_or_else(|| "could not make a key event".to_string())
    };
    match s.kind.as_str() {
        "down" => view.mouseDown(&*mouse(NSEventType::LeftMouseDown)?),
        "up" => view.mouseUp(&*mouse(NSEventType::LeftMouseUp)?),
        "drag" => view.mouseDragged(&*mouse(NSEventType::LeftMouseDragged)?),
        "keydown" => view.keyDown(&*key(NSEventType::KeyDown)?),
        "keyup" => view.keyUp(&*key(NSEventType::KeyUp)?),
        // Text with no key for it arrives the way an input method commits it
        "text" => unsafe {
            let text: Retained<AnyObject> = Retained::cast_unchecked(NSString::from_str(&s.chars));
            let none = NSRange::new(objc2_foundation::NSNotFound as usize, 0);
            let _: () = objc2::msg_send![view, insertText: &*text, replacementRange: none];
        },
        "scroll" => {
            let ev = CGEvent::new_scroll_wheel_event2(None, CGScrollEventUnit::Pixel, 2, s.dy, s.dx, 0)
                .ok_or("could not make a scroll event")?;
            // CoreGraphics counts from the top of the main screen, AppKit from the bottom
            let on_screen = win.convertPointToScreen(at);
            let main_h = MainThreadMarker::new()
                .and_then(|mtm| objc2_app_kit::NSScreen::screens(mtm).firstObject())
                .map(|sc| sc.frame().size.height)
                .unwrap_or(0.0);
            CGEvent::set_location(Some(&ev), objc2_core_foundation::CGPoint::new(on_screen.x, main_h - on_screen.y));
            let ns = NSEvent::eventWithCGEvent(&ev).ok_or("could not make a scroll event")?;
            view.scrollWheel(&*ns);
        }
        other => return Err(format!("unknown step {other}")),
    }
    Ok(())
}

#[tauri::command]
pub async fn look_input(window: WebviewWindow, steps: Vec<Step>) -> Result<(), String> {
    on_webview(&window, move |view, win, tx| {
        let r = steps.iter().try_for_each(|s| send(view, win, s));
        let _ = tx.send(r);
    })
    .await
}

// The webview's own pixels as a PNG, base64, whatever covers the window on screen
#[tauri::command]
pub async fn look_snapshot(window: WebviewWindow) -> Result<String, String> {
    on_webview(&window, move |view, _win, tx| {
        let block = RcBlock::new(move |img: *mut NSImage, err: *mut NSError| {
            let r = (|| {
                if img.is_null() {
                    let why = unsafe { err.as_ref() }.map(|e| e.localizedDescription().to_string());
                    return Err(why.unwrap_or_else(|| "no snapshot".into()));
                }
                let img = unsafe { &*img };
                let tiff = img.TIFFRepresentation().ok_or("no image data")?;
                let rep = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("no bitmap")?;
                let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }
                    .ok_or("png encoding failed")?;
                Ok(base64::engine::general_purpose::STANDARD.encode(png.to_vec()))
            })();
            let _ = tx.send(r);
        });
        unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &block) };
    })
    .await
}
