/// Stops the phone from locking itself, on iOS only since Android does it in MainActivity
#[tauri::command]
pub fn keep_awake(on: bool, app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "ios")]
    app.run_on_main_thread(move || unsafe {
        use objc2::{class, msg_send, runtime::AnyObject};
        let ui: *mut AnyObject = msg_send![class!(UIApplication), sharedApplication];
        if !ui.is_null() {
            let _: () = msg_send![ui, setIdleTimerDisabled: on];
        }
    })
    .map_err(|e| e.to_string())?;
    let _ = (on, app);
    Ok(())
}
