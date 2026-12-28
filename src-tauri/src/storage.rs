use crate::error::{AppError, AppResult};
use serde::Serialize;
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;

#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;

pub(crate) use crate::studio_paths::{is_development_executable, resource_roots};
use crate::studio_paths::{data_root_for, runtime_root_from, bundled_runtime_envs_from};
#[cfg(test)]
use crate::studio_paths::{directory_writable, is_cargo_profile_executable, resolve_data_root};
#[cfg(all(windows, test))]
use crate::studio_paths::choose_windows_runtime_root;
static JSON_WRITE_SEQUENCE: AtomicU64 = AtomicU64::new(0);
// Multiple WebView windows can autosave the same store at once. Serialize the temporary-file
// replacement in the Rust process so a second writer never races the first ReplaceFileW call.
static JSON_WRITE_LOCK: Mutex<()> = Mutex::new(());
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPathsPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_path: Option<String>,
    pub cli_path_supported: bool,
    pub cli_platform: Option<&'static str>,
    pub system_notification_supported: bool,
    #[cfg(target_os = "linux")]
    pub cli_extract_and_run: bool,
    pub data_root: String,
    pub settings_dir: String,
    pub models_dir: String,
    pub outputs_dir: String,
    pub editor_projects_dir: String,
    pub logs_dir: String,
    pub temp_dir: String,
}

pub fn home_dir(app: &AppHandle) -> AppResult<PathBuf> {
    app.path()
        .home_dir()
        .map_err(|error| AppError::Worker(error.to_string()))
}

pub fn data_root_dir(app: &AppHandle) -> AppResult<PathBuf> {
    data_root_for(&home_dir(app)?)
}

pub fn settings_dir(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(data_root_dir(app)?.join("settings"))
}

pub fn models_dir(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(data_root_dir(app)?.join("models"))
}

pub fn outputs_dir(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(data_root_dir(app)?.join("outputs"))
}

pub fn editor_projects_dir(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(data_root_dir(app)?.join("editor-projects"))
}

pub fn logs_dir(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(data_root_dir(app)?.join("logs"))
}

pub fn temp_dir(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(data_root_dir(app)?.join("temp"))
}

// Executable siblings and resource-specific fallbacks stay with their callers.
pub fn runtime_root_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let resource = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()?
        .parent()
        .map(PathBuf::from)
        .ok_or_else(|| AppError::Worker("failed to resolve executable directory".into()))?;
    Ok(runtime_root_from(resource.as_deref(), &exe_dir))
}

pub fn bundled_runtime_envs_dir(app: &AppHandle) -> AppResult<Option<PathBuf>> {
    let resource = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()?
        .parent()
        .map(PathBuf::from)
        .ok_or_else(|| AppError::Worker("failed to resolve executable directory".into()))?;
    Ok(bundled_runtime_envs_from(resource.as_deref(), &exe_dir))
}

pub fn runtime_envs_dir(app: &AppHandle) -> AppResult<PathBuf> {
    #[cfg(any(feature = "vst-lab", target_os = "macos", target_os = "linux"))]
    {
        Ok(data_root_dir(app)?.join("runtime-envs"))
    }
    #[cfg(not(any(feature = "vst-lab", target_os = "macos", target_os = "linux")))]
    {
        crate::studio_paths::windows_envs_root(&runtime_root_dir(app)?, &data_root_dir(app)?)
    }
}

pub fn active_runtime_file(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(runtime_envs_dir(app)?.join("active-runtime.json"))
}

/// pymss's registry of imported ("custom") models.
///
/// Kept under `settings/` rather than with the models themselves: the registry stores absolute
/// paths to files that usually live outside the model directory, so it is app state, not model
/// data, and must not be caught up in a model-directory migration.
pub fn user_models_file(app: &AppHandle) -> AppResult<PathBuf> {
    Ok(settings_dir(app)?.join("user_models.json"))
}

pub fn ensure_app_directories(app: &AppHandle) -> AppResult<()> {
    for dir in [
        data_root_dir(app)?,
        settings_dir(app)?,
        models_dir(app)?,
        outputs_dir(app)?,
        editor_projects_dir(app)?,
        logs_dir(app)?,
        temp_dir(app)?,
    ] {
        std::fs::create_dir_all(dir)?;
    }
    Ok(())
}

pub(crate) fn cli_launcher_path() -> AppResult<Option<PathBuf>> {
    #[cfg(all(windows, not(feature = "vst-lab")))]
    return Ok(std::env::current_exe()?.parent().map(|dir| dir.join("pymss.exe")));

    #[cfg(all(target_os = "macos", not(feature = "vst-lab")))]
    return Ok(crate::studio_paths::macos_bundle_from_executable(&std::env::current_exe()?)
        .map(|bundle| bundle.join("Contents/MacOS/pymss")));

    #[cfg(all(target_os = "linux", not(feature = "vst-lab")))]
    return match std::env::var_os("APPIMAGE") {
        Some(_) => Ok(crate::linux_update::current_image().ok()),
        None => Ok(None),
    };

    #[cfg(any(feature = "vst-lab", not(any(windows, target_os = "macos", target_os = "linux"))))]
    Ok(None)
}

pub fn app_paths_payload(app: &AppHandle) -> AppResult<AppPathsPayload> {
    ensure_app_directories(app)?;
    let cli_launcher = cli_launcher_path()?;
    let cli_path = cli_launcher.as_ref()
        .filter(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned());
    Ok(AppPathsPayload {
        cli_path,
        cli_path_supported: cli_launcher.is_some(),
        cli_platform: cli_launcher.as_ref().map(|_| std::env::consts::OS),
        system_notification_supported: crate::commands::task_notification::supported(),
        #[cfg(target_os = "linux")]
        cli_extract_and_run: cli_launcher.is_some() && crate::studio_paths::appimage_extract_and_run(),
        data_root: data_root_dir(app)?.to_string_lossy().to_string(),
        settings_dir: settings_dir(app)?.to_string_lossy().to_string(),
        models_dir: models_dir(app)?.to_string_lossy().to_string(),
        outputs_dir: outputs_dir(app)?.to_string_lossy().to_string(),
        editor_projects_dir: editor_projects_dir(app)?.to_string_lossy().to_string(),
        logs_dir: logs_dir(app)?.to_string_lossy().to_string(),
        temp_dir: temp_dir(app)?.to_string_lossy().to_string(),
    })
}

const TASK_HISTORY_FILE: &str = "tasks.json";
const TASK_PROGRESS_FILE: &str = "tasks.progress.json";

fn store_file_name(name: &str) -> AppResult<&'static str> {
    match name {
        "app-settings" => Ok("app.json"),
        "task-history" => Ok(TASK_HISTORY_FILE),
        "model-state" => Ok("model-cache.json"),
        "editor-ui" => Ok("editor-ui.json"),
        "audio-tools" => Ok("audio-tools.json"),
        "plugin-tools" => Ok("plugin-tools.json"),
        "plugin-source" => Ok("plugin-source.json"),
        "workflow-state" => Ok("workflows.json"),
        "separate-state" => Ok("separate.json"),
        "update-state" => Ok("update.json"),
        "window-state" => Ok("window.json"),
        _ => Err(AppError::Worker(format!("unknown app store: {name}"))),
    }
}

pub fn app_store_path(app: &AppHandle, name: &str) -> AppResult<PathBuf> {
    Ok(settings_dir(app)?.join(store_file_name(name)?))
}

pub fn read_app_store(app: &AppHandle, name: &str) -> AppResult<Value> {
    ensure_app_directories(app)?;
    let path = app_store_path(app, name)?;
    if name == "workflow-state" {
        return read_workflow_store_file(&path);
    }
    if name == "task-history" {
        return read_task_history(&path);
    }
    Ok(read_optional_json_file(&path)?.unwrap_or(Value::Null))
}

fn read_optional_json_file(path: &Path) -> AppResult<Option<Value>> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    Ok(Some(serde_json::from_str(&content)?))
}

pub fn write_app_store(app: &AppHandle, name: &str, data: &Value) -> AppResult<()> {
    if matches!(name, "task-history" | "task-history-patch") {
        // The atomic writer creates its parent. Avoid probing all portable
        // directories for every checkpoint.
        let path = app_store_path(app, "task-history")?;
        let mut cache = TASK_PROGRESS.lock().unwrap_or_else(|error| error.into_inner());
        return save_task_history(&path, data, name == "task-history-patch", &mut cache);
    }
    ensure_app_directories(app)?;
    let path = app_store_path(app, name)?;
    write_json_file(&path, data)
}

// Keep one current row per changed task, never a second copy of the history.
struct TaskProgress {
    path: PathBuf,
    ids: std::collections::HashSet<String>,
    data: Value,
}

static TASK_PROGRESS: Mutex<Option<TaskProgress>> = Mutex::new(None);

fn read_task_history(path: &Path) -> AppResult<Value> {
    let mut ignored_progress = None;
    let history = {
        // Serialize with task saves without blocking unrelated stores while parsing history.
        let _guard = TASK_PROGRESS.lock().unwrap_or_else(|error| error.into_inner());
        let mut history = read_optional_json_file(path)?.unwrap_or(Value::Null);
        if let Some(progress_path) = task_progress_path(path, &history) {
            match read_optional_json_file(&progress_path) {
                Ok(Some(progress)) => {
                    merge_task_progress(&mut history, progress);
                }
                Ok(None) => {}
                Err(error) => {
                    // Keep the authoritative snapshot usable if the auxiliary progress
                    // overlay is truncated, corrupted, or transiently unreadable.
                    ignored_progress = Some((progress_path, error.to_string()));
                }
            }
        }
        history
    };
    if let Some((progress_path, error)) = ignored_progress {
        crate::session_log::early(
            "WARN",
            "storage.task_progress_ignored",
            &format!("Ignoring unreadable task progress file {}: {error}", progress_path.display()),
        );
    }
    Ok(history)
}

pub(crate) fn task_progress_path(path: &Path, history: &Value) -> Option<PathBuf> {
    (path.file_name()? == TASK_HISTORY_FILE && history["revision"].is_string())
        .then(|| path.with_file_name(TASK_PROGRESS_FILE))
}

pub(crate) fn merge_task_progress(history: &mut Value, mut progress: Value) -> bool {
    if !history["revision"].is_string() || history["revision"] != progress["revision"] {
        return false;
    }
    let (Some(tasks), Some(updates)) = (history["tasks"].as_array_mut(), progress["updates"].as_object_mut()) else {
        return false;
    };
    let mut merged = false;
    for task in tasks {
        let Some(task_id) = task["id"].as_str() else {
            continue;
        };
        let Some(mut update) = updates.remove(task_id) else {
            continue;
        };
        let Some(update_object) = update.as_object_mut() else {
            continue;
        };
        if update_object.get("id").and_then(Value::as_str) != Some(task_id) {
            continue;
        }
        // Replace the row so cleared errors and progress fields stay cleared.
        // The immutable run configuration lives only in the full snapshot.
        if let Some(config) = task.get_mut("runConfig") {
            update_object.insert("runConfig".into(), config.take());
        }
        *task = update;
        merged = true;
    }
    merged
}

fn save_task_history(
    path: &Path,
    data: &Value,
    patch: bool,
    cache: &mut Option<TaskProgress>,
) -> AppResult<()> {
    let tasks = data["tasks"].as_array()
        .ok_or_else(|| AppError::Worker("Task history requires a task list".into()))?;
    let progress_path = path.with_file_name(TASK_PROGRESS_FILE);
    if !patch {
        write_json_file(path, data)?;
        *cache = data["revision"].as_str().map(|revision| TaskProgress {
            path: path.to_owned(),
            ids: tasks.iter().filter_map(|task| task["id"].as_str().map(str::to_owned)).collect(),
            data: serde_json::json!({"revision": revision, "updates": {}}),
        });
        // The new snapshot is authoritative even if cleanup fails on a busy file.
        let _ = std::fs::remove_file(progress_path);
        return Ok(());
    }

    // A rejected checkpoint must not leak partial changes into a later write.
    // The next frontend save after an error always supplies a fresh snapshot.
    let mut progress = cache.take()
        .filter(|entry| entry.path == path && entry.data["revision"] == data["revision"])
        .ok_or_else(|| AppError::Worker("Task history requires a matching snapshot".into()))?;
    for task in tasks {
        let id = task["id"].as_str().filter(|id| progress.ids.contains(*id))
            .ok_or_else(|| AppError::Worker("Unknown task ID in history update".into()))?;
        progress.data["updates"][id] = task.clone();
    }
    write_json_file(&progress_path, &progress.data)?;
    *cache = Some(progress);
    Ok(())
}

fn plugin_tool_key(plugin_name: &str, view_id: &str) -> AppResult<String> {
    let valid = |value: &str, limit: usize| {
        !value.is_empty() && value.len() <= limit
            && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    };
    if !valid(plugin_name, 100) || !valid(view_id, 200) {
        return Err(AppError::Worker("Invalid plugin tool settings namespace".into()));
    }
    Ok(format!("{plugin_name}:{view_id}"))
}

pub fn load_plugin_tool_settings(app: &AppHandle, plugin_name: &str, view_id: &str) -> AppResult<Value> {
    let key = plugin_tool_key(plugin_name, view_id)?;
    let state = read_app_store(app, "plugin-tools")?;
    Ok(state.get(&key).cloned().unwrap_or_else(|| serde_json::json!({})))
}

pub fn save_plugin_tool_settings(app: &AppHandle, plugin_name: &str, view_id: &str, data: &Value) -> AppResult<()> {
    ensure_app_directories(app)?;
    save_plugin_tool_settings_file(&app_store_path(app, "plugin-tools")?, plugin_name, view_id, data)
}

fn save_plugin_tool_settings_file(path: &Path, plugin_name: &str, view_id: &str, data: &Value) -> AppResult<()> {
    let key = plugin_tool_key(plugin_name, view_id)?;
    if !data.is_object() || serde_json::to_vec(data)?.len() > 2 * 1024 * 1024 {
        return Err(AppError::Worker("Plugin tool settings must be an object of at most 2 MiB".into()));
    }
    // Keep the read/merge/write under the same lock used for atomic JSON publication.
    let _guard = JSON_WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let mut state = read_optional_json_file(path)?.unwrap_or_else(|| serde_json::json!({}));
    let object = state.as_object_mut().ok_or_else(|| AppError::Worker("Invalid plugin tool settings store".into()))?;
    object.insert(key, data.clone());
    write_json_file_locked(path, &state)
}

pub(crate) fn write_json_file(path: &Path, data: &Value) -> AppResult<()> {
    let _write_guard = JSON_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    write_json_file_locked(path, data)
}

pub(crate) fn write_editor_project_file(path: &Path, data: &Value) -> AppResult<()> {
    let _write_guard = JSON_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    backup_pre_plugin_project(path, data).map_err(|error| {
        AppError::Worker(format!("Could not preserve the original editor project at {}: {error}", path.display()))
    })?;
    write_json_file_locked(path, data)
}

fn backup_pre_plugin_project(path: &Path, data: &Value) -> AppResult<()> {
    let backup = path.with_file_name("project.pre-plugins.json");
    match std::fs::symlink_metadata(&backup) {
        Ok(metadata) if metadata.is_file() => return Ok(()),
        Ok(_) => return Err(AppError::Worker(format!("The project backup is not a regular file: {}", backup.display()))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let content = match std::fs::read(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let previous: Value = serde_json::from_slice(&content)?;
    let has_legacy_effects = previous.get("tracks").and_then(Value::as_array)
        .is_some_and(|tracks| tracks.iter().any(|track| track.get("effects").is_some_and(Value::is_object)));
    if previous.get("version").and_then(Value::as_u64).unwrap_or(0) >= 4
        || (!has_legacy_effects && data.get("version").and_then(Value::as_u64).unwrap_or(0) < 4)
    {
        return Ok(());
    }

    // Publish a fully synced copy before replacing the project. A second writer
    // cannot replace the first upgrade snapshot, including across processes.
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap_or_else(|| Path::new(".")))?;
    file.write_all(&content)?;
    file.as_file().sync_all()?;
    match file.persist_noclobber(&backup) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
            if std::fs::symlink_metadata(&backup)?.is_file() {
                Ok(())
            } else {
                Err(error.error.into())
            }
        }
        Err(error) => Err(error.error.into()),
    }
}

fn write_json_file_locked(path: &Path, data: &Value) -> AppResult<()> {
    write_json_file_with_replace(path, data, replace_file)
}

fn write_json_file_with_replace(
    path: &Path,
    data: &Value,
    replace: impl FnOnce(&Path, &Path) -> AppResult<()>,
) -> AppResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let content = if path.file_name().is_some_and(|name| name == TASK_HISTORY_FILE || name == TASK_PROGRESS_FILE) {
        serde_json::to_vec(data)?
    } else {
        serde_json::to_vec_pretty(data)?
    };
    let sequence = JSON_WRITE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("store.json");
    let temporary = path.with_file_name(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        sequence,
    ));
    let result = (|| -> AppResult<()> {
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)?;
        file.write_all(&content)?;
        file.sync_all()?;
        drop(file);
        replace(&temporary, path)
    })();
    #[cfg(windows)]
    if let Err(AppError::Io(error)) = &result {
        // ReplaceFileW can remove/rename the old file before reporting these errors.
        // The complete, synced replacement is then the only copy of the latest save.
        if matches!(error.raw_os_error(), Some(1176 | 1177)) {
            return Err(AppError::Worker(format!(
                "Failed to save {}: {error}. Recovery file retained at {}",
                path.display(),
                temporary.display(),
            )));
        }
    }
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

pub fn mutate_workflow_store(app: &AppHandle, mutation: &Value) -> AppResult<Value> {
    ensure_app_directories(app)?;
    let path = app_store_path(app, "workflow-state")?;
    mutate_workflow_store_file(&path, mutation)
}

fn read_workflow_store_file(path: &Path) -> AppResult<Value> {
    let _read_guard = JSON_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    read_workflow_store_file_locked(path)
}

fn read_workflow_store_file_locked(path: &Path) -> AppResult<Value> {
    let content = match std::fs::read(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Value::Null),
        Err(error) => return Err(error.into()),
    };
    if let Ok(state) = serde_json::from_slice::<Value>(&content) {
        return Ok(state);
    }

    let parent = path.parent().ok_or_else(|| AppError::Worker("Workflow store directory is unavailable".into()))?;
    let mut backup = tempfile::Builder::new()
        .prefix("workflows.corrupt-")
        .suffix(".json")
        .tempfile_in(parent)?;
    backup.write_all(&content)?;
    backup.as_file().sync_all()?;
    let (file, backup_path) = backup.keep().map_err(|error| error.error)?;
    drop(file);
    let state = serde_json::json!({
        "workflows": [],
        "selectedWorkflowId": "",
        "recoveryBackupPath": backup_path.to_string_lossy(),
    });
    // The raw backup is durable before replacing the unreadable store. The
    // caller holds JSON_WRITE_LOCK, including when recovering during a save.
    write_json_file_locked(path, &state)?;
    Ok(state)
}

fn mutate_workflow_store_file(path: &Path, mutation: &Value) -> AppResult<Value> {
    let _write_guard = JSON_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let state = read_workflow_store_file_locked(path)?;
    let response = apply_workflow_mutation(state, mutation)?;
    if response.get("conflict").is_none() {
        let next_state = response
            .get("state")
            .ok_or_else(|| AppError::Worker("workflow mutation returned no state".into()))?;
        write_json_file_locked(path, next_state)?;
    }
    Ok(response)
}

fn missing_workflow_id(item: &Value) -> bool {
    item.is_object()
        && item
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .is_none()
}

fn legacy_workflow_index(workflow_list: &[Value], mutation: &Value) -> Option<usize> {
    let legacy_index = mutation
        .get("legacyIndex")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok());
    let legacy_entry = mutation.get("legacyEntry");
    let is_match = |item: &Value| {
        missing_workflow_id(item)
            && legacy_entry
                .map(|expected| expected == item)
                .unwrap_or(true)
    };
    legacy_index
        .filter(|index| workflow_list.get(*index).is_some_and(&is_match))
        .or_else(|| legacy_entry.and_then(|_| workflow_list.iter().position(is_match)))
}

fn normalize_workflow_metadata(value: &Value) -> Option<Value> {
    let source = value.as_object()?;
    let guid = source.get("guid")?.as_str()?.trim();
    if guid.len() != 36 || !guid.bytes().enumerate().all(|(index, byte)| {
        if [8, 13, 18, 23].contains(&index) { byte == b'-' } else { byte.is_ascii_hexdigit() }
    }) {
        return None;
    }
    let mut metadata = serde_json::json!({ "guid": guid.to_ascii_lowercase() });
    for (key, limit) in [("author", 200), ("version", 64), ("studioVersion", 128)] {
        if let Some(value) = source.get(key) {
            let text = value.as_str()?;
            if text.encode_utf16().count() > limit || text.chars().any(|c| c < ' ') {
                return None;
            }
            if !text.trim().is_empty() {
                metadata[key] = Value::String(text.trim().to_string());
            }
        }
    }
    if let Some(value) = source.get("notes") {
        let text = value.as_str()?;
        if text.chars().any(|c| (c < ' ' && !matches!(c, '\n' | '\r' | '\t')) || c == '\u{7f}')
        {
            return None;
        }
        metadata["notes"] = Value::String(text.trim().to_string());
    }
    if let Some(value) = source.get("legacyDescription") {
        let text = value.as_str()?.trim();
        if !text.is_empty() {
            metadata["legacyDescription"] = Value::String(text.to_string());
        }
    }
    Some(metadata)
}

fn workflow_entry_metadata(entry: &Value) -> Option<Value> {
    entry.get("metadata")
        .or_else(|| entry.get("definition")?.get("_metadata"))
        .and_then(normalize_workflow_metadata)
}

fn workflow_legacy_description(entry: &Value, metadata: Option<&Value>) -> String {
    let notes = metadata.and_then(|value| value.get("notes")).and_then(Value::as_str);
    let description = entry.get("description").and_then(Value::as_str).unwrap_or("").trim();
    let current = notes.unwrap_or(description);
    let candidates = [metadata.and_then(|value| value.get("legacyDescription")).and_then(Value::as_str), notes.map(|_| description)];
    let mut preserved: Vec<String> = Vec::new();
    for candidate in candidates.into_iter().flatten() {
        let text = candidate.trim();
        if !text.is_empty() && !current.contains(text) && !preserved.iter().any(|value| value.contains(text)) {
            preserved.push(text.to_string());
        }
    }
    preserved.join("\n\n")
}

fn apply_workflow_mutation(mut state: Value, mutation: &Value) -> AppResult<Value> {
    if !state.is_object() {
        state = serde_json::json!({ "workflows": [], "selectedWorkflowId": "" });
    }
    let state_object = state
        .as_object_mut()
        .ok_or_else(|| AppError::Worker("workflow store must be an object".into()))?;
    let selected_before = state_object
        .get("selectedWorkflowId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let workflows = state_object
        .entry("workflows")
        .or_insert_with(|| Value::Array(Vec::new()));
    if !workflows.is_array() {
        *workflows = Value::Array(Vec::new());
    }
    let workflow_list = workflows
        .as_array_mut()
        .ok_or_else(|| AppError::Worker("workflow list must be an array".into()))?;
    let action = mutation.get("action").and_then(Value::as_str).unwrap_or("");
    let mut conflict = None;

    match action {
        "upsert" => {
            let mut entry = mutation
                .get("entry")
                .cloned()
                .filter(Value::is_object)
                .ok_or_else(|| AppError::Worker("workflow entry is required".into()))?;
            let workflow_id = entry
                .get("id")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or_else(|| AppError::Worker("workflow id is required".into()))?
                .to_string();
            let mut existing_index = workflow_list.iter().position(|item| {
                item.get("id").and_then(Value::as_str) == Some(workflow_id.as_str())
            });
            let has_legacy_reference =
                mutation.get("legacyIndex").is_some() || mutation.get("legacyEntry").is_some();
            let mut legacy_target_mismatch = false;
            if existing_index.is_none() {
                existing_index = legacy_workflow_index(workflow_list, mutation);
                if existing_index.is_none() && has_legacy_reference {
                    legacy_target_mismatch = true;
                }
            }
            let actual_updated_at = existing_index
                .and_then(|index| workflow_list[index].get("updatedAt"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let expected_updated_at = mutation.get("expectedUpdatedAt").and_then(Value::as_u64);
            let force = mutation
                .get("force")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !force
                && (legacy_target_mismatch
                    || (expected_updated_at.is_some()
                        && expected_updated_at.unwrap_or(0) != actual_updated_at))
            {
                conflict = Some(serde_json::json!({
                    "workflowId": workflow_id,
                    "expectedUpdatedAt": expected_updated_at.unwrap_or(0),
                    "actualUpdatedAt": actual_updated_at,
                }));
            } else {
                // A graph editor may save a snapshot captured before publication details changed.
                let metadata = existing_index
                    .and_then(|index| workflow_entry_metadata(&workflow_list[index]))
                    .or_else(|| workflow_entry_metadata(&entry));
                if let Some(metadata) = metadata {
                    entry["metadata"] = metadata;
                } else if entry.get("metadata").is_some_and(|value| !value.is_null()) {
                    return Err(AppError::Worker("invalid workflow metadata".into()));
                }
                if let Some(index) = existing_index {
                    if let Some(description) = workflow_list[index].get("description") {
                        entry["description"] = description.clone();
                    } else if let Some(object) = entry.as_object_mut() {
                        object.remove("description");
                    }
                    let created_at = workflow_list[index]
                        .get("createdAt")
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    if created_at > 0 {
                        entry["createdAt"] = Value::from(created_at);
                    }
                }
                let requested_updated_at =
                    entry.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
                entry["updatedAt"] =
                    Value::from(requested_updated_at.max(actual_updated_at.saturating_add(1)));
                if let Some(index) = existing_index {
                    workflow_list[index] = entry;
                } else {
                    workflow_list.push(entry);
                }
                workflow_list.sort_by(|left, right| {
                    let left_value = left.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
                    let right_value = right.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
                    right_value.cmp(&left_value)
                });
                state_object.insert("selectedWorkflowId".into(), Value::String(workflow_id));
            }
        }
        "metadata" | "notes" => {
            let workflow_id = mutation.get("workflowId").and_then(Value::as_str)
                .filter(|id| !id.trim().is_empty())
                .ok_or_else(|| AppError::Worker("workflow id is required".into()))?;
            let index = workflow_list.iter()
                .position(|entry| entry.get("id").and_then(Value::as_str) == Some(workflow_id))
                .or_else(|| legacy_workflow_index(workflow_list, mutation))
                .ok_or_else(|| AppError::Worker("workflow no longer exists".into()))?;
            let mut metadata = mutation.get("metadata").and_then(normalize_workflow_metadata)
                .ok_or_else(|| AppError::Worker("invalid workflow metadata".into()))?;
            if mutation.get("action").and_then(Value::as_str) == Some("notes")
                && metadata.get("notes").and_then(Value::as_str).is_some_and(|text| text.encode_utf16().count() > 4000)
            {
                return Err(AppError::Worker("invalid workflow metadata".into()));
            }
            let existing_metadata = workflow_entry_metadata(&workflow_list[index]);
            if let Some(existing) = existing_metadata.as_ref() {
                if mutation.get("requireMatchingGuid").and_then(Value::as_bool) == Some(true)
                    && existing["guid"] != metadata["guid"]
                {
                    return Err(AppError::Worker(format!(
                        "WORKFLOW_METADATA_GUID_CONFLICT:{}", existing["guid"].as_str().unwrap_or_default()
                    )));
                }
                metadata["guid"] = existing["guid"].clone();
            }
            if mutation.get("action").and_then(Value::as_str) == Some("notes") {
                let notes = metadata.get("notes").and_then(Value::as_str).unwrap_or("").to_string();
                let legacy = workflow_legacy_description(&workflow_list[index], existing_metadata.as_ref());
                metadata = existing_metadata.unwrap_or(metadata);
                metadata["notes"] = Value::String(notes.clone());
                if !legacy.is_empty() && !notes.contains(&legacy) {
                    metadata["legacyDescription"] = Value::String(legacy);
                } else if let Some(object) = metadata.as_object_mut() {
                    object.remove("legacyDescription");
                }
                workflow_list[index]["description"] = Value::String(notes);
            } else if mutation.get("requireMatchingGuid").and_then(Value::as_bool) == Some(true) {
                for key in ["notes", "legacyDescription"] {
                    if let Some(value) = existing_metadata.as_ref().and_then(|existing| existing.get(key)) {
                        metadata[key] = value.clone();
                    } else if let Some(object) = metadata.as_object_mut() {
                        object.remove(key);
                    }
                }
            }
            // Do not alter graph revisions, ordering or selection for a publication-only edit.
            workflow_list[index]["metadata"] = metadata;
            workflow_list[index]["id"] = Value::String(workflow_id.to_string());
        }
        "delete" => {
            let workflow_id = mutation
                .get("workflowId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let index = workflow_list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(workflow_id))
                .or_else(|| legacy_workflow_index(workflow_list, mutation));
            let actual_updated_at = index
                .and_then(|index| workflow_list[index].get("updatedAt"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let expected_updated_at = mutation.get("expectedUpdatedAt").and_then(Value::as_u64);
            let has_legacy_reference =
                mutation.get("legacyIndex").is_some() || mutation.get("legacyEntry").is_some();
            if (index.is_none() && has_legacy_reference)
                || (expected_updated_at.is_some()
                    && expected_updated_at.unwrap_or(0) != actual_updated_at)
            {
                conflict = Some(serde_json::json!({
                    "workflowId": workflow_id,
                    "expectedUpdatedAt": expected_updated_at.unwrap_or(0),
                    "actualUpdatedAt": actual_updated_at,
                }));
            } else {
                let removed_selected = index
                    .map(|index| workflow_list.remove(index))
                    .and_then(|item| {
                        item.get("id")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .is_some_and(|removed_id| removed_id == selected_before);
                if selected_before == workflow_id || removed_selected {
                    let replacement = workflow_list
                        .first()
                        .and_then(|item| item.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    state_object.insert("selectedWorkflowId".into(), Value::String(replacement));
                }
            }
        }
        "select" => {
            let workflow_id = mutation
                .get("workflowId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let existing_index = workflow_list
                .iter()
                .position(|item| item.get("id").and_then(Value::as_str) == Some(workflow_id));
            let legacy_index = existing_index
                .is_none()
                .then(|| legacy_workflow_index(workflow_list, mutation))
                .flatten();
            let has_legacy_reference =
                mutation.get("legacyIndex").is_some() || mutation.get("legacyEntry").is_some();
            if !workflow_id.is_empty()
                && existing_index.is_none()
                && legacy_index.is_none()
                && has_legacy_reference
            {
                conflict = Some(serde_json::json!({
                    "workflowId": workflow_id,
                    "expectedUpdatedAt": 0,
                    "actualUpdatedAt": 0,
                }));
            } else {
                if let Some(index) = legacy_index {
                    workflow_list[index]["id"] = Value::String(workflow_id.to_string());
                }
                if workflow_id.is_empty() || existing_index.is_some() || legacy_index.is_some() {
                    state_object.insert(
                        "selectedWorkflowId".into(),
                        Value::String(workflow_id.to_string()),
                    );
                }
            }
        }
        "dismiss_recovery" => {
            if let Some(path) = mutation.get("recoveryBackupPath").and_then(Value::as_str) {
                if state_object.get("recoveryBackupPath").and_then(Value::as_str) == Some(path) {
                    state_object.remove("recoveryBackupPath");
                }
            }
        }
        _ => {
            return Err(AppError::Worker(format!(
                "unknown workflow mutation: {action}"
            )))
        }
    }

    if let Some(conflict) = conflict {
        return Ok(serde_json::json!({ "state": state, "conflict": conflict }));
    }
    Ok(serde_json::json!({ "state": state }))
}

#[cfg(windows)]
fn replace_file(temporary: &Path, destination: &Path) -> AppResult<()> {
    if !destination.exists() {
        std::fs::rename(temporary, destination)?;
        return Ok(());
    }
    let destination = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let temporary = temporary
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    retry_file_replacement(|| {
        let replaced = unsafe {
            ReplaceFileW(
                destination.as_ptr(),
                temporary.as_ptr(),
                std::ptr::null(),
                0,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
        if replaced != 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    })?;
    Ok(())
}

#[cfg(windows)]
fn retry_file_replacement(mut replace: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    for attempt in 0..6 {
        match replace() {
            Ok(()) => return Ok(()),
            Err(error) => {
                // 1175 (ERROR_UNABLE_TO_REMOVE_REPLACED) leaves both names intact, so it
                // is safe to retry just like sharing violations. Never retry 1176/1177:
                // those indicate a partially completed replacement.
                let retryable = matches!(error.raw_os_error(), Some(5 | 32 | 33 | 1175));
                if !retryable || attempt == 5 {
                    return Err(error);
                }
            }
        }
        std::thread::sleep(Duration::from_millis(40 * (attempt + 1) as u64));
    }
    unreachable!("ReplaceFileW retry loop must return")
}

#[cfg(not(windows))]
fn replace_file(temporary: &Path, destination: &Path) -> AppResult<()> {
    std::fs::rename(temporary, destination)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        apply_workflow_mutation, resolve_data_root, store_file_name, write_json_file,
        JSON_WRITE_SEQUENCE,
    };
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::Ordering;

    #[test]
    fn optional_json_only_defaults_for_a_missing_file() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        assert_eq!(super::read_optional_json_file(&path).unwrap(), None);
        assert!(super::read_optional_json_file(root.path()).is_err());
        std::fs::write(&path, b"{invalid").unwrap();
        assert!(super::save_plugin_tool_settings_file(&path, "plugin", "tool", &json!({})).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{invalid");
    }

    #[cfg(unix)]
    #[test]
    fn saving_after_a_non_not_found_read_error_preserves_the_existing_entry() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("settings.json");
        std::os::unix::fs::symlink("settings.json", &path).unwrap();
        assert!(super::save_plugin_tool_settings_file(&path, "plugin", "tool", &json!({})).is_err());
        assert_eq!(std::fs::read_link(&path).unwrap(), std::path::Path::new("settings.json"));
    }

    fn path(name: &str) -> PathBuf {
        PathBuf::from(name)
    }

    #[cfg(windows)]
    #[test]
    fn windows_runtime_root_preserves_writable_layout_and_existing_user_selection() {
        let bundled = PathBuf::from("app/python-runtime/runtime-envs");
        let user = PathBuf::from("user/runtime-envs");
        assert_eq!(super::choose_windows_runtime_root(&bundled, &user, false, true), bundled);
        assert_eq!(super::choose_windows_runtime_root(&bundled, &user, false, false), user);
        assert_eq!(super::choose_windows_runtime_root(&bundled, &user, true, true), user);
    }

    #[test]
    fn writeability_probe_preserves_directory_contents_and_does_not_hide_io_errors() {
        let directory = tempfile::tempdir().unwrap();
        let preserved = directory.path().join("user.json");
        std::fs::write(&preserved, b"original").unwrap();
        assert!(super::directory_writable(directory.path()).unwrap());
        assert_eq!(std::fs::read(&preserved).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        assert!(super::directory_writable(&preserved).is_err());
    }

    #[test]
    fn workflow_metadata_preserves_graph_revision_selection_and_later_editor_saves() {
        let guid = "0d971bdd-6b5b-4245-8dd0-aad662b657c9";
        let entry = json!({
            "id": "a", "name": "Original", "createdAt": 10, "updatedAt": 20,
            "definition": { "version": 1, "steps": [] },
            "metadata": { "guid": guid, "author": "Earlier author" },
        });
        let state = json!({ "workflows": [entry, { "id": "b", "updatedAt": 30 }], "selectedWorkflowId": "b" });
        let result = super::apply_workflow_mutation(state.clone(), &json!({
            "action": "metadata", "workflowId": "a",
            "metadata": { "guid": "33333333-3333-4333-8333-333333333333", "author": "Publisher", "version": "1.0.0", "studioVersion": "0.0.25" },
        })).unwrap();
        let published = &result["state"]["workflows"][0];
        assert_eq!(published["metadata"]["guid"], guid);
        assert_eq!(published["updatedAt"], 20);
        assert_eq!(published["definition"], entry["definition"]);
        assert_eq!(result["state"]["selectedWorkflowId"], "b");
        assert_eq!(result["state"]["workflows"][1], state["workflows"][1]);
        let mut stale = entry;
        stale["name"] = json!("Saved by editor");
        stale["updatedAt"] = json!(40);
        let saved = super::apply_workflow_mutation(result["state"].clone(), &json!({
            "action": "upsert", "entry": stale, "expectedUpdatedAt": 20,
        })).unwrap();
        assert!(saved.get("conflict").is_none());
        assert_eq!(saved["state"]["workflows"][0]["metadata"], published["metadata"]);
        assert_eq!(saved["state"]["workflows"][0]["name"], "Saved by editor");
    }

    #[test]
    fn workflow_notes_allow_multiline_text_and_reject_invalid_data() {
        let guid = "0d971bdd-6b5b-4245-8dd0-aad662b657c9";
        let metadata = json!({ "guid": guid, "notes": "  Input requirements\n\tKeep original audio\r\nOutput instructions  " });
        assert_eq!(super::normalize_workflow_metadata(&metadata).unwrap()["notes"], "Input requirements\n\tKeep original audio\r\nOutput instructions");
        for notes in [json!(42), json!([]), json!("bad\u{0000}text"), json!("bad\u{000b}text"), json!("bad\u{007f}text")] {
            assert!(super::normalize_workflow_metadata(&json!({ "guid": guid, "notes": notes })).is_none());
        }
        assert!(super::normalize_workflow_metadata(&json!({ "guid": guid, "notes": "x".repeat(4000) })).is_some());
        assert_eq!(super::normalize_workflow_metadata(&json!({ "guid": guid, "notes": " \n\t " })).unwrap()["notes"], "");
    }

    #[test]
    fn workflow_notes_edits_preserve_publication_and_survive_export_and_editor_saves() {
        let guid = "0d971bdd-6b5b-4245-8dd0-aad662b657c9";
        let entry = json!({ "id": "a", "name": "Workflow", "createdAt": 10, "updatedAt": 20,
            "definition": { "version": 1, "steps": [] }, "metadata": { "guid": guid, "author": "Current author", "version": "2.0.0" } });
        let state = json!({ "workflows": [entry.clone(), { "id": "b", "updatedAt": 30 }], "selectedWorkflowId": "b" });
        let saved = super::apply_workflow_mutation(state, &json!({ "action": "notes", "workflowId": "a",
            "metadata": { "guid": "33333333-3333-4333-8333-333333333333", "author": "Stale author", "version": "1.0.0", "notes": "Input requirements\nOutput instructions" } })).unwrap();
        let current = &saved["state"]["workflows"][0];
        assert_eq!(current["metadata"], json!({ "guid": guid, "author": "Current author", "version": "2.0.0", "notes": "Input requirements\nOutput instructions" }));
        assert_eq!(current["updatedAt"], 20);
        assert_eq!(current["definition"], entry["definition"]);
        assert_eq!(saved["state"]["selectedWorkflowId"], "b");
        let published = super::apply_workflow_mutation(saved["state"].clone(), &json!({ "action": "metadata", "workflowId": "a", "requireMatchingGuid": true,
            "metadata": { "guid": guid, "version": "3.0.0", "notes": "Stale notes" } })).unwrap();
        assert_eq!(published["state"]["workflows"][0]["metadata"]["notes"], current["metadata"]["notes"]);
        let mut stale = entry;
        stale["updatedAt"] = json!(40);
        let edited = super::apply_workflow_mutation(published["state"].clone(), &json!({ "action": "upsert", "entry": stale, "expectedUpdatedAt": 20 })).unwrap();
        assert_eq!(edited["state"]["workflows"][0]["metadata"], published["state"]["workflows"][0]["metadata"]);
        let cleared = super::apply_workflow_mutation(edited["state"].clone(), &json!({ "action": "notes", "workflowId": "a", "metadata": { "guid": guid, "notes": " \n " } })).unwrap();
        assert_eq!(cleared["state"]["workflows"][0]["metadata"], json!({ "guid": guid, "version": "3.0.0", "notes": "" }));
    }

    #[test]
    fn workflow_descriptions_preserve_legacy_text_and_ignore_stale_graph_snapshots() {
        let guid = "0d971bdd-6b5b-4245-8dd0-aad662b657c9";
        let entry = json!({ "id": "a", "name": "Workflow", "description": "Earlier description", "createdAt": 10, "updatedAt": 20,
            "definition": { "version": 1, "steps": [] }, "metadata": { "guid": guid, "notes": "Current description", "version": "1.0.0" } });
        let state = json!({ "workflows": [entry.clone()], "selectedWorkflowId": "a" });
        let saved = super::apply_workflow_mutation(state, &json!({ "action": "notes", "workflowId": "a", "metadata": { "guid": guid, "notes": "Updated description" } })).unwrap();
        let current = &saved["state"]["workflows"][0];
        assert_eq!(current["description"], "Updated description");
        assert_eq!(current["metadata"]["legacyDescription"], "Earlier description");
        assert_eq!(current["updatedAt"], 20);
        let edited = super::apply_workflow_mutation(saved["state"].clone(), &json!({ "action": "upsert", "entry": entry, "expectedUpdatedAt": 20 })).unwrap();
        assert_eq!(edited["state"]["workflows"][0]["description"], "Updated description");
        assert_eq!(edited["state"]["workflows"][0]["metadata"], current["metadata"]);
        let cleared = super::apply_workflow_mutation(edited["state"].clone(), &json!({ "action": "notes", "workflowId": "a", "metadata": { "guid": guid, "notes": "" } })).unwrap();
        assert_eq!(cleared["state"]["workflows"][0]["description"], "");
        assert_eq!(cleared["state"]["workflows"][0]["metadata"]["legacyDescription"], "Earlier description");
        let merged = super::apply_workflow_mutation(cleared["state"].clone(), &json!({ "action": "notes", "workflowId": "a", "metadata": { "guid": guid, "notes": "Updated description\n\nEarlier description" } })).unwrap();
        assert!(merged["state"]["workflows"][0]["metadata"].get("legacyDescription").is_none());
        let before = merged["state"].clone();
        assert!(super::apply_workflow_mutation(before.clone(), &json!({ "action": "notes", "workflowId": "a", "metadata": { "guid": guid, "notes": "x".repeat(4001) } })).is_err());
        assert!(super::normalize_workflow_metadata(&json!({ "guid": guid, "notes": "x".repeat(6000), "legacyDescription": "y".repeat(8000) })).is_some());
    }

    #[test]
    fn workflow_metadata_supports_legacy_ids_and_existing_import_headers() {
        let legacy = json!({ "name": "Legacy", "updatedAt": 20, "definition": {
            "steps": [], "_metadata": { "guid": "0D971BDD-6B5B-4245-8DD0-AAD662B657C9" },
        }});
        let result = super::apply_workflow_mutation(json!({ "workflows": [legacy] }), &json!({
            "action": "metadata", "workflowId": "assigned-id", "legacyIndex": 0, "legacyEntry": legacy,
            "metadata": { "guid": "33333333-3333-4333-8333-333333333333", "author": "  Publisher  " },
        })).unwrap();
        let saved = &result["state"]["workflows"][0];
        assert_eq!(saved["id"], "assigned-id");
        assert_eq!(saved["metadata"]["guid"], "0d971bdd-6b5b-4245-8dd0-aad662b657c9");
        assert_eq!(saved["metadata"]["author"], "Publisher");
        assert_eq!(saved["updatedAt"], 20);
    }

    #[test]
    fn workflow_metadata_validation_and_missing_targets_leave_files_unchanged() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("workflows.json");
        let original = br#"{"workflows":[{"id":"a","definition":{"steps":[]},"updatedAt":20}]}"#;
        std::fs::write(&path, original).unwrap();
        for metadata in [
            json!({"guid": "invalid"}),
            json!({"guid": "0d971bdd-6b5b-4245-8dd0-aad662b657c9", "author": "bad\nname"}),
            json!({"guid": "0d971bdd-6b5b-4245-8dd0-aad662b657c9", "version": "x".repeat(65)}),
            json!({"guid": "0d971bdd-6b5b-4245-8dd0-aad662b657c9", "studioVersion": 1}),
        ] {
            assert!(super::mutate_workflow_store_file(&path, &json!({
                "action": "metadata", "workflowId": "a", "metadata": metadata,
            })).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), original);
        }
        assert!(super::mutate_workflow_store_file(&path, &json!({
            "action": "metadata", "workflowId": "deleted", "metadata": {"guid": "0d971bdd-6b5b-4245-8dd0-aad662b657c9"},
        })).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), original);
    }

    #[test]
    fn workflow_metadata_export_guid_conflicts_leave_the_current_file_unchanged_and_allow_retry() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("workflows.json");
        let editor_guid = "0d971bdd-6b5b-4245-8dd0-aad662b657c9";
        let exported_guid = "33333333-3333-4333-8333-333333333333";
        let editor = json!({ "id": "a", "name": "Edited during export", "updatedAt": 21,
            "definition": { "steps": [] }, "metadata": { "guid": editor_guid } });
        std::fs::write(&path, serde_json::to_vec(&json!({ "workflows": [editor], "selectedWorkflowId": "a" })).unwrap()).unwrap();
        let before = std::fs::read(&path).unwrap();
        let mut publication = json!({ "action": "metadata", "workflowId": "a", "requireMatchingGuid": true,
            "metadata": { "guid": exported_guid, "author": "Publisher", "version": "1.0.0", "studioVersion": "0.0.99" } });
        let error = super::mutate_workflow_store_file(&path, &publication).unwrap_err();
        assert!(error.to_string().contains(&format!("WORKFLOW_METADATA_GUID_CONFLICT:{editor_guid}")));
        assert_eq!(std::fs::read(&path).unwrap(), before);
        publication["metadata"]["guid"] = json!(editor_guid);
        let retried = super::mutate_workflow_store_file(&path, &publication).unwrap();
        assert_eq!(retried["state"]["workflows"][0]["metadata"], publication["metadata"]);
        assert_eq!(retried["state"]["workflows"][0]["updatedAt"], 21);
        assert_eq!(retried["state"]["workflows"][0]["definition"], editor["definition"]);
    }

    #[test]
    fn workflow_metadata_first_export_and_editor_save_choose_one_guid_under_the_write_lock() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("workflows.json");
        let exported_guid = "33333333-3333-4333-8333-333333333333";
        let editor_guid = "0d971bdd-6b5b-4245-8dd0-aad662b657c9";
        std::fs::write(&path, br#"{"workflows":[{"id":"a","name":"Legacy","updatedAt":20,"definition":{"steps":[]}}],"selectedWorkflowId":"a"}"#).unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let export_thread = {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                super::mutate_workflow_store_file(&path, &json!({ "action": "metadata", "workflowId": "a", "requireMatchingGuid": true,
                    "metadata": { "guid": exported_guid, "author": "Publisher" } }))
            })
        };
        let editor_thread = std::thread::spawn({
            let path = path.clone();
            move || {
                barrier.wait();
                super::mutate_workflow_store_file(&path, &json!({ "action": "upsert", "expectedUpdatedAt": 20,
                    "entry": { "id": "a", "name": "Edited", "updatedAt": 21, "definition": { "steps": [] }, "metadata": { "guid": editor_guid } } }))
            }
        });
        let exported = export_thread.join().unwrap();
        editor_thread.join().unwrap().unwrap();
        let state = super::read_workflow_store_file(&path).unwrap();
        assert_eq!(state["workflows"][0]["name"], "Edited");
        match exported {
            Ok(_) => assert_eq!(state["workflows"][0]["metadata"], json!({ "guid": exported_guid, "author": "Publisher" })),
            Err(error) => {
                assert!(error.to_string().contains("WORKFLOW_METADATA_GUID_CONFLICT"));
                assert_eq!(state["workflows"][0]["metadata"], json!({ "guid": editor_guid }));
            }
        }
    }

    #[test]
    fn workflow_recovery_preserves_invalid_utf8_and_json_before_rebuilding() {
        for bytes in [b"\xff\x00\xfe".as_slice(), b"{\"workflows\":".as_slice()] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path().join("workflows.json");
            std::fs::write(&path, bytes).unwrap();
            let state = super::read_workflow_store_file(&path).unwrap();
            let backup = PathBuf::from(state["recoveryBackupPath"].as_str().unwrap());
            assert_eq!(backup.parent(), Some(directory.path()));
            assert_eq!(std::fs::read(&backup).unwrap(), bytes);
            assert_eq!(state["workflows"], json!([]));
            assert_eq!(super::read_workflow_store_file(&path).unwrap(), state);
            assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 2);
        }
    }

    #[test]
    fn workflow_recovery_keeps_healthy_files_unchanged_and_does_not_mask_io_errors() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("workflows.json");
        assert_eq!(super::read_workflow_store_file(&path).unwrap(), serde_json::Value::Null);
        let bytes = b"{\"workflows\": [], \"selectedWorkflowId\": \"\"}\n";
        std::fs::write(&path, bytes).unwrap();
        let state = super::read_workflow_store_file(&path).unwrap();
        assert_eq!(state["workflows"], json!([]));
        assert!(state.get("recoveryBackupPath").is_none());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        let unreadable = directory.path().join("directory.json");
        std::fs::create_dir(&unreadable).unwrap();
        assert!(super::read_workflow_store_file(&unreadable).is_err());
        assert!(unreadable.is_dir());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    #[test]
    fn workflow_recovery_allows_saving_and_preserves_previous_backups() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("workflows.json");
        std::fs::write(&path, b"first invalid file").unwrap();
        let first = super::mutate_workflow_store_file(&path, &json!({
            "action": "upsert", "entry": {"id": "new", "name": "New workflow", "updatedAt": 10},
        })).unwrap();
        let first_backup = PathBuf::from(first["state"]["recoveryBackupPath"].as_str().unwrap());
        assert_eq!(first["state"]["workflows"][0]["id"], "new");
        assert_eq!(std::fs::read(&first_backup).unwrap(), b"first invalid file");
        let conflict = super::mutate_workflow_store_file(&path, &json!({
            "action": "upsert", "entry": {"id": "new", "name": "Stale", "updatedAt": 11},
            "expectedUpdatedAt": 5,
        })).unwrap();
        assert!(conflict.get("conflict").is_some());
        let stale = super::mutate_workflow_store_file(&path, &json!({
            "action": "dismiss_recovery", "recoveryBackupPath": "earlier backup",
        })).unwrap();
        assert_eq!(stale["state"]["recoveryBackupPath"], first["state"]["recoveryBackupPath"]);
        let acknowledged = super::mutate_workflow_store_file(&path, &json!({
            "action": "dismiss_recovery", "recoveryBackupPath": first_backup.to_string_lossy(),
        })).unwrap();
        assert!(acknowledged["state"].get("recoveryBackupPath").is_none());
        assert_eq!(acknowledged["state"]["workflows"][0]["name"], "New workflow");
        assert_eq!(std::fs::read(&first_backup).unwrap(), b"first invalid file");
        std::fs::write(&path, b"second invalid file").unwrap();
        let second = super::read_workflow_store_file(&path).unwrap();
        let second_backup = PathBuf::from(second["recoveryBackupPath"].as_str().unwrap());
        assert_ne!(first_backup, second_backup);
        assert_eq!(std::fs::read(&first_backup).unwrap(), b"first invalid file");
        assert_eq!(std::fs::read(&second_backup).unwrap(), b"second invalid file");
    }

    #[test]
    fn workflow_recovery_serializes_concurrent_readers() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("workflows.json");
        std::fs::write(&path, b"invalid state").unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(6));
        let threads = (0..6).map(|_| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                super::read_workflow_store_file(&path).unwrap()
            })
        }).collect::<Vec<_>>();
        let states = threads.into_iter().map(|thread| thread.join().unwrap()).collect::<Vec<_>>();
        assert!(states.iter().all(|state| state == &states[0]));
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 2);
    }

    #[test]
    #[cfg(windows)]
    fn workflow_recovery_preserves_original_and_backup_when_replacement_is_blocked() {
        use std::os::windows::fs::OpenOptionsExt;
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("workflows.json");
        let original = b"unreadable workflow state";
        std::fs::write(&path, original).unwrap();
        let _reader = std::fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
        assert!(super::read_workflow_store_file(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), original);
        let backups = std::fs::read_dir(directory.path()).unwrap().filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("workflows.corrupt-")).collect::<Vec<_>>();
        assert_eq!(backups.len(), 1);
        assert_eq!(std::fs::read(backups[0].path()).unwrap(), original);
    }

    #[test]
    fn plugin_tool_settings_merge_concurrent_views_without_lost_updates() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("plugin-tools.json");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(8));
        let threads = (0..8).map(|index| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                super::save_plugin_tool_settings_file(&path, "convert", &format!("view-{index}"), &json!({"rate": index})).unwrap();
            })
        }).collect::<Vec<_>>();
        for thread in threads { thread.join().unwrap(); }
        let state: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(state.as_object().unwrap().len(), 8);
        for index in 0..8 { assert_eq!(state[format!("convert:view-{index}")]["rate"], index); }
    }

    #[test]
    fn plugin_tool_settings_reject_invalid_names_and_preserve_corrupt_store() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("plugin-tools.json");
        assert!(super::save_plugin_tool_settings_file(&path, "../outside", "tool", &json!({})).is_err());
        assert!(super::save_plugin_tool_settings_file(&path, "convert", "tool", &json!([])).is_err());
        assert!(!path.exists());
        std::fs::write(&path, "invalid JSON").unwrap();
        assert!(super::save_plugin_tool_settings_file(&path, "convert", "tool", &json!({})).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "invalid JSON");
    }

    #[test]
    fn workflow_mutations_merge_different_editor_saves_into_the_latest_state() {
        let initial = json!({
            "workflows": [
                { "id": "first", "name": "First", "createdAt": 1, "updatedAt": 10 },
                { "id": "second", "name": "Second", "createdAt": 2, "updatedAt": 10 },
            ],
            "selectedWorkflowId": "first",
        });
        let first = apply_workflow_mutation(
            initial,
            &json!({
                "action": "upsert",
                "entry": { "id": "first", "name": "First changed", "createdAt": 1, "updatedAt": 20 },
                "expectedUpdatedAt": 10,
            }),
        )
        .unwrap();
        let second = apply_workflow_mutation(
            first["state"].clone(),
            &json!({
                "action": "upsert",
                "entry": { "id": "second", "name": "Second changed", "createdAt": 2, "updatedAt": 21 },
                "expectedUpdatedAt": 10,
            }),
        )
        .unwrap();
        let workflows = second["state"]["workflows"].as_array().unwrap();
        assert_eq!(workflows.len(), 2);
        assert!(workflows
            .iter()
            .any(|item| item["id"] == "first" && item["name"] == "First changed"));
        assert!(workflows
            .iter()
            .any(|item| item["id"] == "second" && item["name"] == "Second changed"));
    }

    #[test]
    fn workflow_mutation_reports_a_real_persisted_revision_conflict() {
        let state = json!({
            "workflows": [{ "id": "first", "name": "Remote", "createdAt": 1, "updatedAt": 20 }],
            "selectedWorkflowId": "first",
        });
        let response = apply_workflow_mutation(
            state.clone(),
            &json!({
                "action": "upsert",
                "entry": { "id": "first", "name": "Stale", "createdAt": 1, "updatedAt": 21 },
                "expectedUpdatedAt": 10,
            }),
        )
        .unwrap();
        assert_eq!(response["conflict"]["actualUpdatedAt"], 20);
        assert_eq!(response["state"], state);
    }

    #[test]
    fn workflow_mutation_can_clear_the_selected_workflow() {
        let state = json!({
            "workflows": [{ "id": "first", "name": "First", "createdAt": 1, "updatedAt": 10 }],
            "selectedWorkflowId": "first",
        });
        let response = apply_workflow_mutation(
            state,
            &json!({ "action": "select", "workflowId": "" }),
        )
        .unwrap();
        assert_eq!(response["state"]["selectedWorkflowId"], "");
        assert_eq!(response["state"]["workflows"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn workflow_mutation_migrates_a_legacy_entry_without_creating_a_duplicate() {
        let state = json!({
            "workflows": [{ "name": "Legacy", "definition": {}, "createdAt": 1 }],
            "selectedWorkflowId": "",
        });
        let response = apply_workflow_mutation(
            state,
            &json!({
                "action": "upsert",
                "entry": {
                    "id": "workflow_generated",
                    "name": "Migrated",
                    "definition": {},
                    "createdAt": 2,
                    "updatedAt": 10,
                },
                "expectedUpdatedAt": 0,
                "legacyIndex": 0,
            }),
        )
        .unwrap();
        let workflows = response["state"]["workflows"].as_array().unwrap();
        assert_eq!(workflows.len(), 1);
        assert_eq!(workflows[0]["id"], "workflow_generated");
        assert_eq!(workflows[0]["name"], "Migrated");
    }

    #[test]
    fn stale_legacy_index_conflicts_instead_of_creating_a_duplicate() {
        let state = json!({
            "workflows": [{
                "id": "workflow_saved_elsewhere",
                "name": "Remote",
                "definition": {},
                "createdAt": 1,
                "updatedAt": 20,
            }],
            "selectedWorkflowId": "workflow_saved_elsewhere",
        });
        let response = apply_workflow_mutation(
            state.clone(),
            &json!({
                "action": "upsert",
                "entry": {
                    "id": "workflow_generated_locally",
                    "name": "Local",
                    "definition": {},
                    "createdAt": 2,
                    "updatedAt": 10,
                },
                "expectedUpdatedAt": 0,
                "legacyIndex": 0,
            }),
        )
        .unwrap();
        assert!(response.get("conflict").is_some());
        assert_eq!(response["state"], state);
    }

    #[test]
    fn legacy_entry_identity_survives_reordering_before_migration() {
        let target = json!({ "name": "Target legacy", "definition": {}, "updatedAt": 5 });
        let state = json!({
            "workflows": [
                { "name": "Other legacy", "definition": {}, "updatedAt": 7 },
                target.clone(),
            ],
            "selectedWorkflowId": "",
        });
        let response = apply_workflow_mutation(
            state,
            &json!({
                "action": "upsert",
                "entry": {
                    "id": "workflow_target",
                    "name": "Migrated target",
                    "definition": {},
                    "createdAt": 2,
                    "updatedAt": 10,
                },
                "expectedUpdatedAt": 5,
                "legacyIndex": 0,
                "legacyEntry": target,
            }),
        )
        .unwrap();
        let workflows = response["state"]["workflows"].as_array().unwrap();
        assert_eq!(workflows.len(), 2);
        assert!(workflows
            .iter()
            .any(|item| item["id"] == "workflow_target" && item["name"] == "Migrated target"));
        assert!(workflows
            .iter()
            .any(|item| item["name"] == "Other legacy" && item.get("id").is_none()));
    }

    #[test]
    fn legacy_entries_support_select_and_delete_mutations() {
        let first = json!({ "name": "First legacy", "definition": {} });
        let second = json!({ "name": "Second legacy", "definition": {} });
        let state = json!({
            "workflows": [first.clone(), second.clone()],
            "selectedWorkflowId": "",
        });
        let selected = apply_workflow_mutation(
            state,
            &json!({
                "action": "select",
                "workflowId": "workflow_second",
                "legacyIndex": 1,
                "legacyEntry": second,
            }),
        )
        .unwrap();
        assert_eq!(selected["state"]["selectedWorkflowId"], "workflow_second");
        assert_eq!(selected["state"]["workflows"][1]["id"], "workflow_second");

        let deleted = apply_workflow_mutation(
            selected["state"].clone(),
            &json!({
                "action": "delete",
                "workflowId": "workflow_first",
                "legacyIndex": 0,
                "legacyEntry": first,
            }),
        )
        .unwrap();
        let workflows = deleted["state"]["workflows"].as_array().unwrap();
        assert_eq!(workflows.len(), 1);
        assert_eq!(workflows[0]["id"], "workflow_second");
    }

    #[test]
    fn stale_legacy_delete_and_select_report_conflicts() {
        let legacy = json!({ "name": "Legacy", "definition": {} });
        let migrated = json!({
            "id": "workflow_remote",
            "name": "Legacy",
            "definition": {},
            "updatedAt": 20,
        });
        let state = json!({
            "workflows": [migrated],
            "selectedWorkflowId": "workflow_remote",
        });
        for action in ["delete", "select"] {
            let response = apply_workflow_mutation(
                state.clone(),
                &json!({
                    "action": action,
                    "workflowId": "workflow_stale",
                    "legacyIndex": 0,
                    "legacyEntry": legacy,
                }),
            )
            .unwrap();
            assert!(response.get("conflict").is_some(), "{action}");
            assert_eq!(response["state"], state, "{action}");
        }
    }

    #[test]
    fn stale_delete_does_not_remove_a_newer_workflow_revision() {
        let state = json!({
            "workflows": [{
                "id": "workflow",
                "name": "Updated elsewhere",
                "definition": {},
                "createdAt": 1,
                "updatedAt": 20,
            }],
            "selectedWorkflowId": "workflow",
        });
        let response = apply_workflow_mutation(
            state.clone(),
            &json!({
                "action": "delete",
                "workflowId": "workflow",
                "expectedUpdatedAt": 10,
            }),
        )
        .unwrap();
        assert_eq!(response["conflict"]["actualUpdatedAt"], 20);
        assert_eq!(response["state"], state);
    }

    struct ResourceFixture(PathBuf);

    impl ResourceFixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "pymss-resource-layout-{}-{}",
                std::process::id(),
                JSON_WRITE_SEQUENCE.fetch_add(1, Ordering::Relaxed),
            ));
            std::fs::create_dir(&root).unwrap();
            Self(root)
        }
    }

    impl Drop for ResourceFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn runtime_layouts_keep_resource_up_resources_and_exe_priority() {
        let fixture = ResourceFixture::new();
        let resource = fixture.0.join("Pymss.app/Contents/Resources");
        let exe = fixture.0.join("Pymss.app/Contents/MacOS");
        let candidates = [
            resource.join("python-runtime"),
            resource.join("_up_/python-runtime"),
            resource.join("resources/python-runtime"),
            exe.join("python-runtime"),
        ];
        for candidate in candidates.iter().rev() {
            std::fs::create_dir_all(candidate).unwrap();
            assert_eq!(super::runtime_root_from(Some(&resource), &exe), *candidate);
            let envs = candidate.join("runtime-envs");
            std::fs::create_dir_all(&envs).unwrap();
            assert_eq!(super::bundled_runtime_envs_from(Some(&resource), &exe), Some(envs));
        }
    }

    #[test]
    fn bundled_env_discovery_does_not_assume_the_first_runtime_root_contains_envs() {
        let fixture = ResourceFixture::new();
        let resource = fixture.0.join("resources");
        let exe = fixture.0.join("portable");
        std::fs::create_dir_all(resource.join("python-runtime")).unwrap();
        let envs = exe.join("python-runtime/runtime-envs");
        std::fs::create_dir_all(&envs).unwrap();
        assert_eq!(super::runtime_root_from(Some(&resource), &exe), resource.join("python-runtime"));
        assert_eq!(super::bundled_runtime_envs_from(Some(&resource), &exe), Some(envs));
    }

    #[test]
    fn missing_runtime_root_has_a_fixed_fallback_but_bundled_envs_are_optional() {
        let fixture = ResourceFixture::new();
        let resource = fixture.0.join("resources");
        let exe = fixture.0.join("installer");
        for resource in [Some(resource.as_path()), None] {
            assert_eq!(super::runtime_root_from(resource, &exe), exe.join("python-runtime"));
            assert_eq!(super::bundled_runtime_envs_from(resource, &exe), None);
        }
        assert!(!exe.exists());
    }

    #[test]
    fn runtime_directory_selection_ignores_files_and_accepts_missing_resource_api() {
        let fixture = ResourceFixture::new();
        let resource = fixture.0.join("resources");
        let exe = fixture.0.join("portable");
        std::fs::create_dir_all(&resource).unwrap();
        std::fs::write(resource.join("python-runtime"), b"not a directory").unwrap();
        let envs = exe.join("python-runtime/runtime-envs");
        std::fs::create_dir_all(&envs).unwrap();
        for resource in [Some(resource.as_path()), None, Some(exe.as_path())] {
            assert_eq!(super::runtime_root_from(resource, &exe), exe.join("python-runtime"));
            assert_eq!(super::bundled_runtime_envs_from(resource, &exe), Some(envs.clone()));
        }
    }

    #[test]
    fn development_detection_does_not_treat_packaged_bundle_paths_as_a_checkout() {
        let target = path("workspace/src-tauri/target");
        for relative in ["debug/pymss.exe", "release/pymss.exe", "aarch64-apple-darwin/release/pymss"] {
            assert!(super::is_cargo_profile_executable(&target.join(relative), &target));
        }
        for relative in [
            "release/bundle/Pymss.app/Contents/MacOS/pymss",
            "release/bundle/portable/pymss.exe",
            "debug/deps/pymss.exe",
            "unrelated/pymss.exe",
        ] {
            assert!(!super::is_cargo_profile_executable(&target.join(relative), &target));
        }
    }

    #[test]
    fn separate_state_has_a_store_file() {
        assert_eq!(store_file_name("separate-state").unwrap(), "separate.json");
    }

    #[test]
    fn audio_tools_has_a_store_file() {
        assert_eq!(store_file_name("audio-tools").unwrap(), "audio-tools.json");
    }

    #[test]
    fn update_state_has_a_store_file() {
        assert_eq!(store_file_name("update-state").unwrap(), "update.json");
    }

    #[test]
    fn task_history_checkpoints_leave_the_snapshot_untouched_and_restore_latest_rows() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.json");
        let progress = root.path().join("tasks.progress.json");
        let mut cache = None;
        let prior = json!({"id":"old","status":"done","logs":["原始日志".repeat(10000)]});
        let config = json!({"workbench":{"bindings":{"inputs":{"input":{"files":["录音.wav"]}}}}});
        let start = json!({"revision":"a","tasks":[
            {"id":"second","status":"preparing"},
            {"id":"first","status":"separating","progressCurrent":1,"runConfig":config},
            prior
        ]});
        super::save_task_history(&path, &start, false, &mut cache).unwrap();
        let snapshot = std::fs::read(&path).unwrap();
        let first = json!({"id":"first","status":"done","files":["result.wav"]});
        let second = json!({"id":"second","status":"separating","logs":["a\nb"]});
        for row in [&json!({"id":"first","status":"separating","progressCurrent":2}), &second, &first] {
            let patch = json!({"revision":"a","tasks":[row]});
            super::save_task_history(&path, &patch, true, &mut cache).unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), snapshot);
            assert!(std::fs::metadata(&progress).unwrap().len() < 512);
        }
        drop(cache);
        let mut completed = first;
        completed["runConfig"] = config;
        let restored = super::read_task_history(&path).unwrap();
        assert_eq!(restored, json!({"revision":"a","tasks":[second,completed,prior]}));
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[test]
    fn task_history_deletions_and_new_snapshots_invalidate_old_progress() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.json");
        let progress = root.path().join("tasks.progress.json");
        let mut cache = None;
        let active = json!({"id":"active","status":"preparing"});
        let initial = json!({"revision":"before","tasks":[active,{"id":"removed","status":"done"}]});
        super::save_task_history(&path, &initial, false, &mut cache).unwrap();
        let patch = json!({"revision":"before","tasks":[{"id":"active","status":"separating"}]});
        super::save_task_history(&path, &patch, true, &mut cache).unwrap();
        let stale = std::fs::read(&progress).unwrap();
        let retained = json!({"revision":"after","tasks":[active]});
        super::save_task_history(&path, &retained, false, &mut cache).unwrap();
        assert!(!progress.exists());
        std::fs::write(&progress, stale).unwrap();
        assert!(super::save_task_history(&path, &patch, true, &mut cache).is_err());
        assert_eq!(super::read_task_history(&path).unwrap(), retained);
        super::save_task_history(&path, &retained, false, &mut cache).unwrap();
        let unknown = json!({"revision":"after","tasks":[
            {"id":"active","status":"done"}, {"id":"removed","status":"done"}
        ]});
        assert!(super::save_task_history(&path, &unknown, true, &mut cache).is_err());
        assert!(cache.is_none());
        assert_eq!(super::read_task_history(&path).unwrap(), retained);
        let final_state = json!({"tasks":[{"id":"active","status":"cancelled"}]});
        super::save_task_history(&path, &final_state, false, &mut cache).unwrap();
        assert!(!progress.exists());
        assert!(cache.is_none());
        assert_eq!(super::read_task_history(&path).unwrap(), final_state);
    }

    #[test]
    fn task_history_rewrites_legacy_json_compactly_without_dropping_task_data() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(store_file_name("task-history").unwrap());
        let history = json!({"tasks": [
            {"id":"first","logs":["line 1\nline 2"],"outputs":[{"path":"录音.wav"}]},
            {"id":"second","runConfig":{"workbench":{"bindings":{"inputs":{}}}}}
        ]});
        let legacy = serde_json::to_vec_pretty(&history).unwrap();
        std::fs::write(&path, &legacy).unwrap();
        let loaded = super::read_task_history(&path).unwrap();
        assert_eq!(loaded, history);
        super::save_task_history(&path, &loaded, false, &mut None).unwrap();
        let saved = std::fs::read(&path).unwrap();
        assert_eq!(serde_json::from_slice::<serde_json::Value>(&saved).unwrap(), history);
        assert!(saved.len() < legacy.len());
        let settings = root.path().join("app.json");
        write_json_file(&settings, &history).unwrap();
        assert_eq!(std::fs::read(settings).unwrap(), legacy);
    }

    #[test]
    fn task_history_ignores_corrupt_or_malformed_progress_without_losing_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("tasks.json");
        let progress = root.path().join("tasks.progress.json");
        let config = json!({"runMode":"model","outputLayout":"flat"});
        let snapshot = json!({"revision":"rev-1","tasks":[
            {"id":"first","status":"separating","runConfig":config},
            {"id":"second","status":"preparing","runConfig":config},
            {"id":"third","status":"queued","runConfig":config},
            {"id":"fourth","status":"queued","runConfig":config}
        ]});
        super::save_task_history(&path, &snapshot, false, &mut None).unwrap();

        // Corrupt JSON in the auxiliary progress overlay must not block reading the valid snapshot.
        std::fs::write(&progress, "{truncated").unwrap();
        assert_eq!(super::read_task_history(&path).unwrap(), snapshot);

        // Non-object or mismatched update rows must never panic or clobber valid snapshot rows.
        std::fs::write(&progress, serde_json::to_vec(&json!({
            "revision": "rev-1",
            "updates": {
                "first": 123,
                "second": null,
                "third": {"id": "wrong-id", "status": "done"},
                "fourth": {"id": "fourth", "status": "done"}
            }
        })).unwrap()).unwrap();
        let restored = super::read_task_history(&path).unwrap();
        assert_eq!(restored["tasks"][0], snapshot["tasks"][0]);
        assert_eq!(restored["tasks"][1], snapshot["tasks"][1]);
        assert_eq!(restored["tasks"][2], snapshot["tasks"][2]);
        assert_eq!(restored["tasks"][3], json!({"id":"fourth","status":"done","runConfig":config}));

        // Direct merge calls must require a string revision rather than matching Null == Null.
        let mut without_revision = json!({"tasks":[{"id":"first","status":"preparing"}]});
        assert!(!super::merge_task_progress(
            &mut without_revision,
            json!({"updates":{"first":{"id":"first","status":"done"}}}),
        ));
        assert_eq!(without_revision["tasks"][0]["status"], "preparing");
    }

    #[test]
    fn json_writes_replace_existing_content_without_leaving_temporary_files() {
        let root = std::env::temp_dir().join(format!(
            "pymss-storage-test-{}-{}",
            std::process::id(),
            JSON_WRITE_SEQUENCE.fetch_add(1, Ordering::Relaxed),
        ));
        let path = root.join("settings.json");
        write_json_file(&path, &json!({ "value": 1 })).unwrap();
        write_json_file(&path, &json!({ "value": 2 })).unwrap();

        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(stored, json!({ "value": 2 }));
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn editor_upgrade_backup_preserves_original_bytes_and_is_never_overwritten() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.json");
        let backup = root.path().join("project.pre-plugins.json");
        let original = b"{\n  \"id\": \"old\", \"version\": 3, \"tracks\": [{\"effects\": {\"delay\": 0.3}}], \"future\": [1, 2]\n}\n";
        std::fs::write(&path, original).unwrap();
        let mut next: serde_json::Value = serde_json::from_slice(original).unwrap();
        // Autosave/enrichment can run before the user adds their first plugin.
        next["name"] = json!("Renamed");
        super::write_editor_project_file(&path, &next).unwrap();
        assert_eq!(std::fs::read(&backup).unwrap(), original);
        next["version"] = json!(4);
        next["pluginChain"] = json!([{ "id": "slot", "state": "sha256:retained" }]);
        super::write_editor_project_file(&path, &next).unwrap();
        super::write_editor_project_file(&path, &next).unwrap();
        assert_eq!(std::fs::read(&backup).unwrap(), original);
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved, next);
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[test]
    fn editor_upgrade_backup_covers_v3_without_effects_but_not_new_or_existing_v4_projects() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.json");
        let backup = root.path().join("project.pre-plugins.json");
        let old = json!({ "id": "project", "version": 3, "tracks": [] });
        super::write_editor_project_file(&path, &old).unwrap();
        super::write_editor_project_file(&path, &old).unwrap();
        assert!(!backup.exists());
        let upgraded = json!({ "id": "project", "version": 4, "masterLimiter": { "enabled": true } });
        super::write_editor_project_file(&path, &upgraded).unwrap();
        let stored: serde_json::Value = serde_json::from_slice(&std::fs::read(&backup).unwrap()).unwrap();
        assert_eq!(stored, old);
        let new_root = tempfile::tempdir().unwrap();
        let new_path = new_root.path().join("project.json");
        super::write_editor_project_file(&new_path, &upgraded).unwrap();
        super::write_editor_project_file(&new_path, &upgraded).unwrap();
        assert!(!new_root.path().join("project.pre-plugins.json").exists());
    }

    #[test]
    fn editor_upgrade_backup_failure_keeps_original_project_until_retry() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.json");
        let backup = root.path().join("project.pre-plugins.json");
        let old = b"{\"id\":\"project\",\"version\":3}";
        std::fs::write(&path, old).unwrap();
        std::fs::create_dir(&backup).unwrap();
        let next = json!({ "id": "project", "version": 4 });
        let error = super::write_editor_project_file(&path, &next).unwrap_err();
        assert!(error.to_string().contains("Could not preserve the original editor project"));
        assert_eq!(std::fs::read(&path).unwrap(), old);
        std::fs::remove_dir(&backup).unwrap();
        super::write_editor_project_file(&path, &next).unwrap();
        assert_eq!(std::fs::read(&backup).unwrap(), old);
    }

    #[test]
    fn editor_upgrade_backup_serializes_concurrent_first_saves() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.json");
        let old = b"{\"id\":\"project\",\"version\":3}";
        std::fs::write(&path, old).unwrap();
        std::thread::scope(|scope| {
            for revision in 1..=4 {
                let path = &path;
                scope.spawn(move || super::write_editor_project_file(path, &json!({
                    "id": "project", "version": 4, "revision": revision
                })).unwrap());
            }
        });
        assert_eq!(std::fs::read(root.path().join("project.pre-plugins.json")).unwrap(), old);
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved["version"], 4);
        assert!(saved["revision"].as_u64().is_some_and(|revision| (1..=4).contains(&revision)));
    }

    #[cfg(windows)]
    #[test]
    fn json_save_retries_unable_to_remove_replaced_without_touching_the_old_file() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.json");
        let old = br#"{"revision":1}"#;
        std::fs::write(&path, old).unwrap();
        let mut attempts = 0;
        super::write_json_file_with_replace(&path, &json!({ "revision": 2 }), |temp, dest| {
            super::retry_file_replacement(|| {
                attempts += 1;
                assert_eq!(std::fs::read(dest).unwrap(), old);
                let pending: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(temp).unwrap()).unwrap();
                assert_eq!(pending, json!({ "revision": 2 }));
                if attempts < 3 {
                    Err(std::io::Error::from_raw_os_error(1175))
                } else {
                    std::fs::rename(temp, dest)
                }
            })?;
            Ok(())
        })
        .unwrap();
        assert_eq!(attempts, 3);
        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(stored, json!({ "revision": 2 }));
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn persistent_replacement_failure_is_bounded_and_keeps_the_previous_save() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.json");
        let old = br#"{"revision":1}"#;
        std::fs::write(&path, old).unwrap();
        let mut attempts = 0;
        let error = super::write_json_file_with_replace(&path, &json!({ "revision": 2 }), |_, _| {
            super::retry_file_replacement(|| {
                attempts += 1;
                Err(std::io::Error::from_raw_os_error(1175))
            })?;
            Ok(())
        })
        .unwrap_err();
        assert_eq!(attempts, 6);
        assert!(matches!(error,
            crate::error::AppError::Io(error) if error.raw_os_error() == Some(1175)));
        assert_eq!(std::fs::read(&path).unwrap(), old);
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn partial_replacements_are_not_retried_and_keep_a_complete_recovery_file() {
        for code in [1176, 1177] {
            let root = tempfile::tempdir().unwrap();
            let path = root.path().join("project.json");
            std::fs::write(&path, br#"{"revision":1}"#).unwrap();
            let mut recovery = PathBuf::new();
            let mut attempts = 0;
            let error = super::write_json_file_with_replace(
                &path,
                &json!({ "revision": 2 }),
                |temp, dest| {
                    recovery = temp.to_path_buf();
                    super::retry_file_replacement(|| {
                        attempts += 1;
                        if code == 1176 {
                            std::fs::remove_file(dest)?;
                        } else {
                            std::fs::rename(dest, root.path().join("original.json"))?;
                        }
                        Err(std::io::Error::from_raw_os_error(code))
                    })?;
                    Ok(())
                },
            )
            .unwrap_err();
            assert_eq!(attempts, 1);
            assert!(!path.exists());
            assert!(error.to_string().contains(&recovery.display().to_string()));
            let pending: serde_json::Value =
                serde_json::from_slice(&std::fs::read(recovery).unwrap()).unwrap();
            assert_eq!(pending, json!({ "revision": 2 }));
        }
    }

    #[cfg(windows)]
    #[test]
    fn non_transient_file_errors_fail_without_retrying() {
        for code in [2, 87, 112] {
            let mut attempts = 0;
            let error = super::retry_file_replacement(|| {
                attempts += 1;
                Err(std::io::Error::from_raw_os_error(code))
            })
            .unwrap_err();
            assert_eq!(attempts, 1);
            assert_eq!(error.raw_os_error(), Some(code));
        }
    }

    #[cfg(windows)]
    #[test]
    fn json_save_succeeds_after_a_windows_reader_releases_its_handle() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("project.json");
        write_json_file(&path, &json!({ "revision": 1 })).unwrap();
        let reader = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&path)
            .unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            drop(reader);
        });
        let result = write_json_file(&path, &json!({ "revision": 2 }));
        release.join().unwrap();
        result.unwrap();
        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(stored, json!({ "revision": 2 }));
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }


    #[test]
    fn env_root_has_highest_priority() {
        let root = resolve_data_root(
            Some(path("env-data")),
            path("dev-data"),
            Some(path("portable-data")),
            path("legacy-data"),
            true,
        );

        assert_eq!(root, path("env-data"));
    }

    #[test]
    fn development_uses_project_local_data() {
        let root = resolve_data_root(
            None,
            path("dev-data"),
            Some(path("portable-data")),
            path("legacy-data"),
            true,
        );

        assert_eq!(root, path("dev-data"));
    }

    #[test]
    fn release_portable_uses_portable_data() {
        let root = resolve_data_root(
            None,
            path("dev-data"),
            Some(path("portable-data")),
            path("legacy-data"),
            false,
        );

        assert_eq!(root, path("portable-data"));
    }

    #[test]
    fn release_without_portable_marker_uses_legacy_data() {
        let root = resolve_data_root(None, path("dev-data"), None, path("legacy-data"), false);

        assert_eq!(root, path("legacy-data"));
    }
}
