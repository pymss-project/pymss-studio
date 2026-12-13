//! Remember the main window's size and maximized state between launches.

use crate::{session_log, storage};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, LogicalSize, Manager, Window};

const STORE_NAME: &str = "window-state";
const MAIN_WINDOW: &str = "main";

/// Logical size, so the window keeps its apparent size when the display scale changes.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct SavedWindow {
    width: f64,
    height: f64,
    maximized: bool,
}

#[derive(Default)]
pub struct MainWindowState {
    restored: Mutex<bool>,
    current: Mutex<Option<SavedWindow>>,
}

fn fit(saved: SavedWindow, available: LogicalSize<f64>) -> LogicalSize<f64> {
    LogicalSize::new(saved.width.min(available.width), saved.height.min(available.height))
}

/// Apply the saved size once, before the main window is first shown.
pub fn restore(window: &Window) {
    if window.label() != MAIN_WINDOW {
        return;
    }
    let state = window.state::<MainWindowState>();
    if std::mem::replace(&mut *state.restored.lock().unwrap(), true) {
        return;
    }
    let saved = storage::read_app_store(window.app_handle(), STORE_NAME)
        .ok()
        .and_then(|value| serde_json::from_value::<SavedWindow>(value).ok());
    let Some(saved) = saved else { return };
    *state.current.lock().unwrap() = Some(saved);
    // The last size may come from a larger display than the one in use now.
    let size = match window.current_monitor() {
        Ok(Some(monitor)) => fit(saved, monitor.work_area().size.to_logical(monitor.scale_factor())),
        _ => LogicalSize::new(saved.width, saved.height),
    };
    let _ = window.set_size(size);
    let _ = window.center();
    if saved.maximized {
        let _ = window.maximize();
    }
}

/// Track the size to return to; maximizing keeps the previous normal size.
pub fn record_resize(window: &Window) {
    if window.label() != MAIN_WINDOW || window.is_minimized().unwrap_or(true) {
        return;
    }
    let state = window.state::<MainWindowState>();
    if !*state.restored.lock().unwrap() {
        return;
    }
    let (Ok(maximized), Ok(size), Ok(scale)) = (window.is_maximized(), window.inner_size(), window.scale_factor()) else {
        return;
    };
    let mut current = state.current.lock().unwrap();
    match current.as_mut() {
        Some(saved) if maximized => saved.maximized = true,
        _ => {
            let size = size.to_logical::<f64>(scale);
            *current = Some(SavedWindow { width: size.width, height: size.height, maximized });
        }
    }
}

pub fn save(app: &AppHandle) {
    let Some(current) = *app.state::<MainWindowState>().current.lock().unwrap() else { return };
    let result = serde_json::to_value(current)
        .map_err(Into::into)
        .and_then(|value| storage::write_app_store(app, STORE_NAME, &value));
    if let Err(error) = result {
        session_log::append(app, "WARN", "app.window_state.save_failed", vec![("error", error.to_string())]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_size_is_limited_to_the_available_area() {
        let saved = SavedWindow { width: 2400.0, height: 900.0, maximized: false };
        assert_eq!(fit(saved, LogicalSize::new(1536.0, 824.0)), LogicalSize::new(1536.0, 824.0));
        assert_eq!(fit(saved, LogicalSize::new(2560.0, 1400.0)), LogicalSize::new(2400.0, 900.0));
    }
}
