use crate::error::{AppError, AppResult};
use crate::model_dir_migration::{
    self, CancelModelDirMigrationRequest, ConfirmModelDirMigrationSwitchRequest,
    PrepareModelDirChangeRequest, RespondModelDirMigrationConflictRequest,
    StartModelDirMigrationRequest,
};
use crate::python::worker::{
    bundled_bin_dirs, cleanup_editor_export_temp_files, editor_export_task_token, run_worker_once,
    run_worker_with_payload, spawn_worker_background, EXTERNAL_RUNTIME_SUPPORTED,
};
use crate::session_log::{self, DebugLogContent, DebugLogInfo, DebugLogReport};
use crate::state::{AppState, ProxySettings};
use crate::storage;
use crate::update_manager;
use crate::workflow_editors::{self, RegistrySnapshot, WorkflowEditorKind, WorkflowEditors};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildInfo {
    version: &'static str,
    git_commit: &'static str,
    git_tag: &'static str,
    git_ref: &'static str,
    run_id: &'static str,
    run_attempt: &'static str,
    repository: &'static str,
    repository_owner: &'static str,
    build_time: &'static str,
    target: &'static str,
    variant: &'static str,
    update_supported: bool,
    official: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugRuntimeFileInfo {
    kind: String,
    source: String,
    path: String,
    exists: bool,
    editable: bool,
    content: Option<String>,
    backup_path: String,
    backup_exists: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugRuntimePointersPayload {
    runtime_envs_dir: String,
    active_runtime_file: String,
    files: Vec<DebugRuntimeFileInfo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugRuntimeWriteRequest {
    path: String,
    content: String,
    backup: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugRuntimeRestoreRequest {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugActiveRuntimeOverrideRequest {
    backend: String,
    python_path: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DebugRuntimeBackup {
    existed: bool,
    content: Option<String>,
}

const DEBUG_RUNTIME_MAX_FILE_BYTES: usize = 256 * 1024;

#[tauri::command]
pub fn get_build_info() -> BuildInfo {
    BuildInfo {
        version: env!("CARGO_PKG_VERSION"),
        git_commit: option_env!("PYMSS_BUILD_GIT_COMMIT").unwrap_or(""),
        git_tag: option_env!("PYMSS_BUILD_GIT_TAG").unwrap_or(""),
        git_ref: option_env!("PYMSS_BUILD_GIT_REF").unwrap_or(""),
        run_id: option_env!("PYMSS_BUILD_RUN_ID").unwrap_or(""),
        run_attempt: option_env!("PYMSS_BUILD_RUN_ATTEMPT").unwrap_or(""),
        repository: option_env!("PYMSS_BUILD_REPOSITORY").unwrap_or(""),
        repository_owner: option_env!("PYMSS_BUILD_REPOSITORY_OWNER").unwrap_or(""),
        build_time: option_env!("PYMSS_BUILD_TIME").unwrap_or(""),
        target: option_env!("PYMSS_BUILD_TARGET").unwrap_or("dev"),
        variant: option_env!("PYMSS_BUILD_VARIANT").unwrap_or("development"),
        update_supported: !cfg!(feature = "vst-lab")
            && option_env!("PYMSS_BUILD_UPDATE_SUPPORTED") == Some("true")
            && option_env!("PYMSS_BUILD_OFFICIAL") == Some("true")
            && update_manager::update_supported(),
        official: option_env!("PYMSS_BUILD_OFFICIAL") == Some("true"),
    }
}

#[tauri::command]
pub async fn check_managed_update(
    app: AppHandle,
    channel: update_manager::UpdateChannel,
    endpoint_override: Option<String>,
    source: Option<update_manager::UpdateSource>,
) -> AppResult<Option<update_manager::ManagedUpdateInfo>> {
    if cfg!(feature = "vst-lab") {
        return Err(AppError::Worker("Updates are disabled in VST Lab".into()));
    }
    let source = source.unwrap_or_default();
    let started = std::time::Instant::now();
    session_log::append(&app, "INFO", "update.check.started", vec![
        ("channel", format!("{channel:?}").to_ascii_lowercase()),
        ("source", format!("{source:?}").to_ascii_lowercase()),
        ("customEndpoint", endpoint_override.as_deref().is_some_and(|value| !value.trim().is_empty()).to_string()),
    ]);
    let result = update_manager::check(&app, channel, endpoint_override, source).await;
    let outcome = match &result { Ok(Some(_)) => "available", Ok(None) => "no_update", Err(_) => "failed" };
    session_log::append(&app, if result.is_err() { "ERROR" } else { "INFO" }, "update.check.completed", vec![
        ("outcome", outcome.into()), ("durationMs", started.elapsed().as_millis().to_string()),
        ("reason", result.as_ref().err().map(update_manager::check_failure_kind).unwrap_or("").into()),
    ]);
    result
}

#[tauri::command]
pub async fn start_managed_update(
    app: AppHandle,
    channel: update_manager::UpdateChannel,
    endpoint_override: Option<String>,
    expected_version: String,
    source: Option<update_manager::UpdateSource>,
) -> AppResult<()> {
    if cfg!(feature = "vst-lab") {
        return Err(AppError::Worker("Updates are disabled in VST Lab".into()));
    }
    let result = update_manager::start(&app, channel, endpoint_override, expected_version.clone(), source.unwrap_or_default()).await;
    if let Err(error) = &result {
        session_log::append(&app, "ERROR", "update.install", vec![
            ("version", expected_version), ("reason", error.to_string()),
        ]);
    }
    result
}

/// Fails while running work still blocks the installation of a downloaded update.
#[tauri::command]
pub async fn check_managed_update_install(app: AppHandle) -> AppResult<()> {
    update_manager::ensure_install_ready(&app)
}

#[tauri::command]
pub async fn install_managed_update() -> AppResult<()> {
    update_manager::install_downloaded()
}

#[tauri::command]
pub fn get_managed_update_state() -> Value {
    serde_json::json!({ "restartRequired": update_manager::restart_required() })
}

#[tauri::command]
pub async fn check_application_integrity(app: AppHandle) -> AppResult<update_manager::ApplicationIntegrity> {
    let report = tauri::async_runtime::spawn_blocking(update_manager::check_application_integrity)
        .await.map_err(|error| AppError::Worker(error.to_string()))?;
    if let Some(detail) = &report.detail {
        session_log::append(&app, "WARN", "update.integrity", vec![("reason", detail.clone())]);
    }
    Ok(report)
}

#[tauri::command]
pub async fn start_application_repair(app: AppHandle, source: Option<update_manager::UpdateSource>) -> AppResult<()> {
    let result = update_manager::repair(&app, source.unwrap_or_default()).await;
    if let Err(error) = &result {
        session_log::append(&app, "ERROR", "update.repair", vec![("reason", error.to_string())]);
    }
    result
}

#[tauri::command]
pub fn confirm_managed_update_startup(window: tauri::WebviewWindow) -> AppResult<()> {
    if cfg!(feature = "vst-lab") {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    if window.label() == "main" {
        crate::macos_update::confirm_startup(window.app_handle())?;
    }
    #[cfg(target_os = "linux")]
    if window.label() == "main" {
        crate::linux_update::confirm_startup(window.app_handle())?;
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = window;
    Ok(())
}

#[tauri::command]
pub async fn worker_health(app: AppHandle) -> AppResult<Value> {
    run_worker_once(&app, "health")
}

#[tauri::command]
pub async fn debug_editor_playback(app: AppHandle, snapshot: Value) -> AppResult<()> {
    if session_log::developer_mode_enabled() {
        session_log::append(&app, "DEBUG", "editor.playback", vec![("snapshot", snapshot.to_string())]);
    }
    Ok(())
}

#[tauri::command]
pub async fn debug_log_info(app: AppHandle) -> AppResult<DebugLogInfo> {
    require_runtime_debug_developer_mode(&app)?;
    session_log::info(&app)
}

#[tauri::command]
pub fn write_frontend_log(app: AppHandle, window: tauri::WebviewWindow, record: Value) -> AppResult<()> {
    let mut record = crate::log_record::LogRecord::from_payload(&record)
        .ok_or_else(|| AppError::Worker("Invalid frontend log record".into()))?;
    record.source = "studio".into();
    record.context.insert("windowLabel".into(), Value::String(window.label().into()));
    session_log::append_record(&app, record);
    Ok(())
}

#[tauri::command]
pub async fn debug_log_read(app: AppHandle) -> AppResult<DebugLogContent> {
    require_runtime_debug_developer_mode(&app)?;
    session_log::read_tail(&app)
}

#[tauri::command]
pub async fn debug_log_clear(app: AppHandle) -> AppResult<DebugLogInfo> {
    require_runtime_debug_developer_mode(&app)?;
    session_log::clear(&app)
}

#[tauri::command]
pub async fn debug_log_create_report(app: AppHandle, payload: Option<Value>) -> AppResult<DebugLogReport> {
    require_runtime_debug_developer_mode(&app)?;
    session_log::create_diagnostic_report(&app, payload.as_ref())
}

#[tauri::command]
pub async fn get_env_info(app: AppHandle) -> AppResult<Value> {
    run_worker_once(&app, "env_info")
}

#[tauri::command]
pub async fn start_env_check(app: AppHandle, request_id: String) -> AppResult<Value> {
    let handle = app.clone();
    std::thread::spawn(move || {
        let result = run_worker_once(&handle, "env_info");
        match result {
            Ok(payload) => {
                let _ = handle.emit(
                    "pymss://worker-event",
                    serde_json::json!({
                        "type": "env_info",
                        "requestId": request_id,
                        "taskId": Value::Null,
                        "timestamp": Value::Null,
                        "payload": payload,
                    }),
                );
            }
            Err(error) => {
                let _ = handle.emit(
                    "pymss://worker-event",
                    serde_json::json!({
                        "type": "error",
                        "requestId": request_id,
                        "taskId": Value::Null,
                        "timestamp": Value::Null,
                        "payload": {
                            "code": "ENV_CHECK_FAILED",
                            "message": error.to_string(),
                            "recoverable": true,
                        },
                    }),
                );
            }
        }
    });

    Ok(serde_json::json!({ "started": true }))
}

#[tauri::command]
pub async fn list_models(app: AppHandle, payload: Option<Value>) -> AppResult<Value> {
    run_worker_with_payload(&app, "list_models", payload)
}

// Only hold the staging slot during sync. Inference never needs this lock.
fn with_config_staging(
    state: &AppState,
    run: impl FnOnce(&Path) -> AppResult<Value>,
) -> AppResult<Value> {
    let mut slot = state.config_staging.try_lock().map_err(|_| {
        AppError::Worker("RUNTIME_BUSY: A model configuration update is in progress.".into())
    })?;
    let staging = match slot.take() {
        Some(dir) => dir,
        None => tempfile::Builder::new().prefix("pymss-config-").tempdir()?,
    };
    let result = run(staging.path());
    if matches!(&result, Err(AppError::Worker(message)) if message.starts_with("RUNTIME_BUSY")) {
        // Keep only the files for the next user-initiated sync. Rebuild its plan from disk.
        *slot = Some(staging);
    }
    result
}

#[tauri::command]
pub async fn sync_catalog_configs(app: AppHandle, payload: Value) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        // Keep the same directory through both the network transfer and publication.
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        let _directory = crate::cli_access::model_directory_reader(&storage::settings_dir(&app)?)?;
        with_config_staging(&app.state::<AppState>(), |staging| {
            let request = serde_json::json!({
                "stagingDir": staging, "modelDir": payload.get("modelDir"), "source": payload.get("source"),
            });
            let plan = run_worker_with_payload(&app, "prepare_catalog_configs", Some(request))?;
            if !plan["pending"].as_object().is_some_and(|pending| !pending.is_empty()) {
                return Ok(plan);
            }
            let publish = serde_json::json!({"stagingDir": staging, "plan": plan});
            run_worker_with_payload(&app, "sync_catalog_configs", Some(publish))
        })
    })
        .await
        .map_err(|error| AppError::Worker(format!("Model configuration update failed: {error}")))?
}

#[tauri::command]
pub async fn debug_catalog_info(app: AppHandle) -> AppResult<Value> {
    run_worker_with_payload(&app, "debug_catalog_info", None)
}

#[tauri::command]
pub async fn debug_catalog_save(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "debug_catalog_save", Some(payload))
}

#[tauri::command]
pub async fn debug_catalog_reset(app: AppHandle) -> AppResult<Value> {
    run_worker_with_payload(&app, "debug_catalog_reset", None)
}

#[tauri::command]
pub async fn debug_model_config(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "debug_model_config", Some(payload))
}

#[tauri::command]
pub async fn get_model_info(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "model_info", Some(payload))
}

#[tauri::command]
pub async fn delete_model(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "delete_model", Some(payload))
}

#[tauri::command]
pub async fn inspect_custom_model(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "inspect_custom_model", Some(payload))
}

/// Import a local model. Backgrounded because copying multi-GB weights and verifying them by
/// really loading the model both take long enough to need progress and cancellation.
#[tauri::command]
pub async fn start_custom_model_import(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let name = payload
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if name.trim().is_empty() {
        return Err(AppError::Worker("missing custom model name".into()));
    }
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("custom_model_import_{}", chrono_like_timestamp()));
    // One import at a time. pymss registers by rewriting the whole registry file (read, append,
    // write), so two concurrent imports would race and silently drop one of the registrations.
    if let Ok(tasks) = state.tasks.lock() {
        if tasks.keys().any(|id| id.starts_with("custom_model_import_")) {
            return Err(AppError::Worker("a custom model import is already running".into()));
        }
    }
    let mut payload = payload;
    if let Some(object) = payload.as_object_mut() {
        object.insert("taskId".to_string(), Value::String(task_id.clone()));
    }
    spawn_worker_background(app, state, "import_custom_model", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn unregister_custom_model(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "unregister_custom_model", Some(payload))
}

#[tauri::command]
pub async fn relink_custom_model(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "relink_custom_model", Some(payload))
}

#[tauri::command]
pub async fn start_model_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let model = payload
        .get("model")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing model".into()))?;
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "delete_{}_{}",
                model.replace(|c: char| !c.is_ascii_alphanumeric(), "_"),
                chrono_like_timestamp()
            )
        });
    let mut payload = payload;
    if let Some(object) = payload.as_object_mut() {
        object.insert("taskId".to_string(), Value::String(task_id.clone()));
    }
    spawn_worker_background(app, state, "delete_model", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn get_model_storage_summary(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "model_storage_summary", Some(payload))
}

#[tauri::command]
pub async fn delete_tool_model(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "delete_tool_model", Some(payload))
}

#[tauri::command]
pub async fn cleanup_model_residual_files(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "cleanup_model_residual_files", Some(payload))
}

#[tauri::command]
pub async fn start_cleanup_model_residual_files(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("cleanup_residual_{}", chrono_like_timestamp()));
    let mut payload = payload;
    if let Some(object) = payload.as_object_mut() {
        object.insert("taskId".to_string(), Value::String(task_id.clone()));
    }
    spawn_worker_background(
        app,
        state,
        "cleanup_model_residual_files",
        task_id.clone(),
        payload,
    )?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn download_model(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "download_model", Some(payload))
}

#[tauri::command]
pub async fn start_model_download(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let model = payload
        .get("model")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing model".into()))?;
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "download_{}_{}",
                model.replace(|c: char| !c.is_ascii_alphanumeric(), "_"),
                chrono_like_timestamp()
            )
        });
    let mut payload = payload;
    if let Some(object) = payload.as_object_mut() {
        object.insert("taskId".to_string(), Value::String(task_id.clone()));
    }
    spawn_worker_background(app, state, "download_model", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn update_proxy_settings(
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let mode = payload
        .get("mode")
        .and_then(Value::as_str)
        .unwrap_or("system")
        .to_string();
    let url = payload
        .get("url")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let bypass = payload
        .get("bypass")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    validate_proxy_settings(&mode, &url)?;
    let next = ProxySettings { mode, url, bypass };
    {
        let mut guard = state
            .proxy_settings
            .lock()
            .map_err(|_| AppError::Worker("proxy_settings lock poisoned".into()))?;
        *guard = next.clone();
    }
    Ok(serde_json::json!({ "ok": true, "mode": next.mode }))
}

fn validate_proxy_settings(mode: &str, url: &str) -> AppResult<()> {
    if !matches!(mode, "system" | "none" | "custom") {
        return Err(AppError::Worker("INVALID_PROXY_MODE: unsupported proxy mode".into()));
    }
    if mode != "custom" {
        return Ok(());
    }
    let normalized = if url.contains("://") {
        url.trim().to_string()
    } else if url.trim().is_empty() {
        String::new()
    } else {
        format!("http://{}", url.trim())
    };
    let (scheme, authority) = normalized
        .split_once("://")
        .ok_or_else(|| AppError::Worker("INVALID_PROXY_URL: missing proxy scheme".into()))?;
    if !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https" | "socks5" | "socks5h") {
        return Err(AppError::Worker("UNSUPPORTED_PROXY_SCHEME: unsupported proxy scheme".into()));
    }
    let authority = authority.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    let (host, port) = if host_port.starts_with('[') {
        let end = host_port
            .find(']')
            .ok_or_else(|| AppError::Worker("INVALID_PROXY_URL: invalid IPv6 host".into()))?;
        let port = host_port
            .get(end + 1..)
            .unwrap_or("")
            .strip_prefix(':')
            .unwrap_or("");
        (&host_port[1..end], port)
    } else {
        host_port
            .rsplit_once(':')
            .ok_or_else(|| AppError::Worker("INVALID_PROXY_PORT: proxy port is required".into()))?
    };
    if host.is_empty() {
        return Err(AppError::Worker("INVALID_PROXY_URL: proxy host is missing".into()));
    }
    let port = port
        .parse::<u16>()
        .map_err(|_| AppError::Worker("INVALID_PROXY_PORT: proxy port is invalid".into()))?;
    if port == 0 {
        return Err(AppError::Worker("INVALID_PROXY_PORT: proxy port is invalid".into()));
    }
    Ok(())
}

#[tauri::command]
pub async fn test_proxy_connection(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "test_connection", Some(payload))
}

#[tauri::command]
pub async fn runtime_info(app: AppHandle, payload: Option<Value>) -> AppResult<Value> {
    run_worker_with_payload(&app, "runtime_info", payload)
}

#[tauri::command]
pub async fn runtime_env_sizes(app: AppHandle) -> AppResult<Value> {
    run_worker_with_payload(&app, "runtime_env_sizes", None)
}

#[tauri::command]
pub async fn runtime_core_versions(app: AppHandle, payload: Option<Value>) -> AppResult<Value> {
    run_worker_with_payload(&app, "runtime_core_versions", payload)
}

#[tauri::command]
pub async fn optional_runtime_package_status(
    app: AppHandle,
    package: String,
) -> AppResult<Value> {
    run_worker_with_payload(
        &app,
        "optional_package_status",
        Some(serde_json::json!({ "package": package })),
    )
}

#[tauri::command]
pub async fn manage_optional_runtime_package(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let package = payload
        .get("package")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::Worker("missing optional runtime package".into()))?;
    let task_prefix = format!("optional_package_{package}_");
    if let Ok(tasks) = state.tasks.lock() {
        if tasks.keys().any(|id| id.starts_with(&task_prefix)) {
            return Err(AppError::Worker(format!(
                "optional package operation is already running: {package}"
            )));
        }
    }
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("{task_prefix}{}", chrono_like_timestamp()));
    let mut payload = payload;
    if let Some(object) = payload.as_object_mut() {
        object.insert("taskId".to_string(), Value::String(task_id.clone()));
    }
    spawn_worker_background(
        app,
        state,
        "manage_optional_package",
        task_id.clone(),
        payload,
    )?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

fn require_windows_runtime_management() -> AppResult<()> {
    if cfg!(windows) {
        Ok(())
    } else {
        Err(AppError::Worker("runtime management is only available on Windows".into()))
    }
}

fn runtime_management_supported(platform: &str) -> bool {
    matches!(platform, "windows" | "linux")
}

fn require_runtime_management() -> AppResult<()> {
    if runtime_management_supported(std::env::consts::OS) {
        Ok(())
    } else {
        Err(AppError::Worker("RUNTIME_PLATFORM_UNSUPPORTED: Runtime management is only available on Windows and Linux".into()))
    }
}

#[tauri::command]
pub async fn start_runtime_install(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    require_runtime_management()?;
    let backend = payload
        .get("backend")
        .and_then(Value::as_str)
        .unwrap_or("cpu")
        .to_string();
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("runtime_install_{}", chrono_like_timestamp()));
    let mut payload = payload;
    if let Some(object) = payload.as_object_mut() {
        object.insert("taskId".to_string(), Value::String(task_id.clone()));
        object.insert("backend".to_string(), Value::String(backend.clone()));
    }
    spawn_worker_background(app, state, "install_runtime", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

fn developer_mode_enabled(app: &AppHandle) -> AppResult<bool> {
    let settings = storage::read_app_store(app, "app-settings")?;
    Ok(settings.get("developerMode").and_then(Value::as_bool) == Some(true))
}

fn require_external_runtime(app: &AppHandle) -> AppResult<()> {
    if EXTERNAL_RUNTIME_SUPPORTED || developer_mode_enabled(app)? {
        Ok(())
    } else {
        Err(AppError::Worker("EXTERNAL_RUNTIME_UNSUPPORTED: Registering a Python environment is available on Windows and Linux".into()))
    }
}

#[tauri::command]
pub async fn discover_external_runtimes(app: AppHandle) -> AppResult<Value> {
    require_external_runtime(&app)?;
    run_worker_with_payload(&app, "discover_external_runtimes", None)
}

#[tauri::command]
pub async fn probe_external_runtime(app: AppHandle, payload: Value) -> AppResult<Value> {
    require_external_runtime(&app)?;
    run_worker_with_payload(&app, "probe_external_runtime", Some(payload))
}

#[tauri::command]
pub async fn start_external_runtime_install(
    app: AppHandle,
    state: State<'_, AppState>,
    mut payload: Value,
) -> AppResult<Value> {
    require_external_runtime(&app)?;
    let task_id = payload.get("taskId").and_then(Value::as_str).map(str::to_string)
        .unwrap_or_else(|| format!("external_runtime_{}", chrono_like_timestamp()));
    let object = payload.as_object_mut().ok_or_else(|| AppError::Worker("Invalid environment registration request".into()))?;
    object.insert("taskId".into(), task_id.clone().into());
    spawn_worker_background(app, state, "install_external_runtime", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn remove_external_runtime(app: AppHandle) -> AppResult<Value> {
    require_external_runtime(&app)?;
    run_worker_with_payload(&app, "remove_external_runtime", Some(serde_json::json!({})))
}

#[tauri::command]
pub async fn runtime_hardware_inventory(app: AppHandle) -> AppResult<Value> {
    run_worker_with_payload(&app, "runtime_hardware_inventory", None)
}

#[tauri::command]
pub async fn runtime_install_plan(app: AppHandle, payload: Value) -> AppResult<Value> {
    require_runtime_management()?;
    run_worker_with_payload(&app, "runtime_install_plan", Some(payload))
}

#[tauri::command]
pub async fn recover_runtime(app: AppHandle, payload: Value) -> AppResult<Value> {
    require_runtime_management()?;
    run_worker_with_payload(&app, "recover_runtime", Some(payload))
}

#[tauri::command]
pub async fn start_runtime_rollback(
    app: AppHandle, state: State<'_, AppState>, mut payload: Value,
) -> AppResult<Value> {
    require_runtime_management()?;
    let task_id = payload.get("taskId").and_then(Value::as_str).map(str::to_string)
        .unwrap_or_else(|| format!("runtime_rollback_{}", chrono_like_timestamp()));
    let object = payload.as_object_mut().ok_or_else(|| AppError::Worker("Invalid runtime rollback request".into()))?;
    object.insert("taskId".into(), task_id.clone().into());
    object.entry("backend").or_insert_with(|| Value::String("rocm".into()));
    spawn_worker_background(app, state, "rollback_runtime", task_id.clone(), payload)?;
    Ok(serde_json::json!({"taskId": task_id, "started": true}))
}

fn prepare_runtime_gpu_probe_payload(mut payload: Value) -> AppResult<(String, Value)> {
    let object = payload.as_object_mut()
        .ok_or_else(|| AppError::Worker("Invalid GPU diagnostics request".into()))?;
    let task_id = match object.get("taskId") {
        None => format!("runtime_gpu_probe_{}", chrono_like_timestamp()),
        Some(Value::String(value)) if !value.is_empty() && value.len() <= 128
            && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')) => value.clone(),
        _ => return Err(AppError::Worker("Invalid GPU diagnostics task identifier".into())),
    };
    object.insert("taskId".into(), task_id.clone().into());
    Ok((task_id, payload))
}

#[tauri::command]
pub async fn start_runtime_gpu_probe(
    app: AppHandle, state: State<'_, AppState>, payload: Value,
) -> AppResult<Value> {
    require_runtime_management()?;
    let (task_id, payload) = prepare_runtime_gpu_probe_payload(payload)?;
    spawn_worker_background(app, state, "runtime_gpu_probe", task_id.clone(), payload)?;
    Ok(serde_json::json!({"taskId": task_id, "started": true}))
}

#[tauri::command]
pub async fn runtime_gpu_probe_report(app: AppHandle) -> AppResult<Value> {
    require_runtime_management()?;
    run_worker_with_payload(&app, "runtime_gpu_probe_report", None)
}

#[tauri::command]
pub async fn cancel_runtime_gpu_probe(
    app: AppHandle, state: State<'_, AppState>, task_id: String,
) -> AppResult<bool> {
    cancel_task(app, state, task_id).await
}

#[tauri::command]
pub async fn cancel_runtime_install(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
) -> AppResult<bool> {
    cancel_task(app, state, task_id).await
}

#[tauri::command]
pub async fn cancel_runtime_core_update(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
) -> AppResult<bool> {
    cancel_task(app, state, task_id).await
}

#[tauri::command]
pub async fn activate_runtime(app: AppHandle, payload: Value) -> AppResult<Value> {
    if payload.get("backend").and_then(Value::as_str) == Some("external") {
        require_external_runtime(&app)?;
    } else {
        require_runtime_management()?;
    }
    run_worker_with_payload(&app, "activate_runtime", Some(payload))
}

#[tauri::command]
pub async fn delete_runtime(app: AppHandle, payload: Value) -> AppResult<Value> {
    require_runtime_management()?;
    run_worker_with_payload(&app, "delete_runtime", Some(payload))
}

fn debug_runtime_backup_path(path: &Path) -> AppResult<PathBuf> {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| AppError::Worker("invalid runtime debug path".into()))?;
    Ok(path.with_file_name(format!("{name}.debug-backup.json")))
}

fn debug_runtime_allowed_roots(app: &AppHandle) -> AppResult<Vec<(PathBuf, String)>> {
    Ok(vec![(storage::runtime_envs_dir(app)?, "application".to_string())])
}

pub(crate) fn require_runtime_debug_developer_mode(app: &AppHandle) -> AppResult<()> {
    let settings = storage::read_app_store(app, "app-settings")?;
    if settings.get("developerMode").and_then(Value::as_bool) == Some(true) {
        return Ok(());
    }
    Err(AppError::Worker("runtime debug commands require developer mode".into()))
}

fn debug_runtime_file_kind(root: &Path, path: &Path) -> Option<&'static str> {
    if path == root.join("active-runtime.json") {
        return Some("active-runtime");
    }
    let relative = path.strip_prefix(root).ok()?;
    let parts = relative.components().collect::<Vec<_>>();
    if parts.len() == 2 && relative.file_name().and_then(|value| value.to_str()) == Some("pyvenv.cfg") {
        return Some("pyvenv");
    }
    None
}

fn canonicalize_debug_runtime_path(path: &Path) -> AppResult<PathBuf> {
    if path.is_file() {
        Ok(std::fs::canonicalize(path)?)
    } else {
        let parent = path
            .parent()
            .ok_or_else(|| AppError::Worker("invalid runtime debug path".into()))?;
        let canonical_parent = std::fs::canonicalize(parent)?;
        Ok(canonical_parent.join(path.file_name().ok_or_else(|| AppError::Worker("invalid runtime debug path".into()))?))
    }
}

fn resolve_debug_runtime_path(app: &AppHandle, value: &str) -> AppResult<(PathBuf, String, String)> {
    let path = PathBuf::from(value.trim());
    if path.components().any(|component| matches!(component, std::path::Component::ParentDir)) {
        return Err(AppError::Worker("runtime debug path must not contain parent traversal".into()));
    }
    for (root, source) in debug_runtime_allowed_roots(app)? {
        if !path.starts_with(&root) {
            continue;
        }
        let canonical_root = std::fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
        let canonical_path = canonicalize_debug_runtime_path(&path)?;
        if !canonical_path.starts_with(&canonical_root) {
            return Err(AppError::Worker("runtime debug path resolves outside allowed runtime files".into()));
        }
        if let Some(kind) = debug_runtime_file_kind(&canonical_root, &canonical_path) {
            return Ok((canonical_path, kind.to_string(), source));
        }
    }
    Err(AppError::Worker("runtime debug path is outside allowed runtime files".into()))
}

fn debug_runtime_file_info(kind: &str, source: &str, path: PathBuf) -> AppResult<DebugRuntimeFileInfo> {
    let backup = debug_runtime_backup_path(&path)?;
    let exists = path.is_file();
    let content = if exists { std::fs::read_to_string(&path).ok() } else { None };
    Ok(DebugRuntimeFileInfo {
        kind: kind.to_string(),
        source: source.to_string(),
        path: path.to_string_lossy().to_string(),
        exists,
        editable: !exists || content.is_some(),
        content,
        backup_path: backup.to_string_lossy().to_string(),
        backup_exists: backup.is_file(),
    })
}

fn collect_debug_runtime_files(app: &AppHandle) -> AppResult<Vec<DebugRuntimeFileInfo>> {
    let mut files = Vec::new();
    for (root, source) in debug_runtime_allowed_roots(app)? {
        files.push(debug_runtime_file_info("active-runtime", &source, root.join("active-runtime.json"))?);
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let env_dir = entry.path();
                if env_dir.is_dir() {
                    files.push(debug_runtime_file_info("pyvenv", &source, env_dir.join("pyvenv.cfg"))?);
                }
            }
        }
    }
    Ok(files)
}

fn create_debug_runtime_backup(path: &Path) -> AppResult<()> {
    let backup_path = debug_runtime_backup_path(path)?;
    if backup_path.is_file() {
        return Ok(());
    }
    let backup = if path.is_file() {
        DebugRuntimeBackup { existed: true, content: Some(std::fs::read_to_string(path)?) }
    } else {
        DebugRuntimeBackup { existed: false, content: None }
    };
    if let Some(parent) = backup_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(backup_path, serde_json::to_string_pretty(&backup)?)?;
    Ok(())
}

#[tauri::command]
pub async fn debug_runtime_pointers(app: AppHandle) -> AppResult<DebugRuntimePointersPayload> {
    require_runtime_debug_developer_mode(&app)?;
    Ok(DebugRuntimePointersPayload {
        runtime_envs_dir: storage::runtime_envs_dir(&app)?.to_string_lossy().to_string(),
        active_runtime_file: storage::active_runtime_file(&app)?.to_string_lossy().to_string(),
        files: collect_debug_runtime_files(&app)?,
    })
}

#[tauri::command]
pub async fn debug_runtime_write_file(app: AppHandle, payload: DebugRuntimeWriteRequest) -> AppResult<DebugRuntimePointersPayload> {
    require_windows_runtime_management()?;
    require_runtime_debug_developer_mode(&app)?;
    if payload.content.len() > DEBUG_RUNTIME_MAX_FILE_BYTES {
        return Err(AppError::Worker("runtime debug file is too large".into()));
    }
    let (path, _kind, _source) = resolve_debug_runtime_path(&app, &payload.path)?;
    if payload.backup.unwrap_or(true) {
        create_debug_runtime_backup(&path)?;
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, payload.content)?;
    debug_runtime_pointers(app).await
}

#[tauri::command]
pub async fn debug_runtime_restore_file(app: AppHandle, payload: DebugRuntimeRestoreRequest) -> AppResult<DebugRuntimePointersPayload> {
    require_windows_runtime_management()?;
    require_runtime_debug_developer_mode(&app)?;
    let (path, _kind, _source) = resolve_debug_runtime_path(&app, &payload.path)?;
    let backup_path = debug_runtime_backup_path(&path)?;
    if !backup_path.is_file() {
        return Err(AppError::Worker("runtime debug backup does not exist".into()));
    }
    let backup: DebugRuntimeBackup = serde_json::from_str(&std::fs::read_to_string(&backup_path)?)?;
    if backup.existed {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, backup.content.unwrap_or_default())?;
    } else if path.is_file() {
        std::fs::remove_file(&path)?;
    }
    std::fs::remove_file(backup_path)?;
    debug_runtime_pointers(app).await
}

fn validate_debug_runtime_override(backend: &str, python_path: &str) -> AppResult<(String, String)> {
    let backend = backend.trim().to_lowercase();
    if !matches!(backend.as_str(), "cpu" | "cuda" | "xpu" | "rocm" | "mlx") {
        return Err(AppError::Worker("runtime debug backend is unsupported".into()));
    }
    let python_path = python_path.trim();
    if python_path.is_empty() {
        return Err(AppError::Worker("runtime debug python path is required".into()));
    }
    let python = PathBuf::from(python_path);
    if !python.is_absolute() {
        return Err(AppError::Worker("runtime debug python path must be absolute".into()));
    }
    let python = python
        .canonicalize()
        .map_err(|_| AppError::Worker("runtime debug python path does not exist".into()))?;
    if !python.is_file() {
        return Err(AppError::Worker("runtime debug python path is not a file".into()));
    }
    let path_backend = python
        .parent()
        .and_then(Path::parent)
        .and_then(Path::file_name)
        .and_then(|value| value.to_str());
    if !path_backend.is_some_and(|value| value.eq_ignore_ascii_case(&backend)) {
        return Err(AppError::Worker("runtime debug python path does not match the selected backend".into()));
    }
    Ok((backend, python.to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn debug_runtime_override_active(app: AppHandle, payload: DebugActiveRuntimeOverrideRequest) -> AppResult<DebugRuntimePointersPayload> {
    require_windows_runtime_management()?;
    require_runtime_debug_developer_mode(&app)?;
    let (backend, python_path) = validate_debug_runtime_override(&payload.backend, &payload.python_path)?;
    let path = storage::active_runtime_file(&app)?;
    create_debug_runtime_backup(&path)?;
    let content = serde_json::json!({
        "backend": backend,
        "pythonPath": python_path,
        "debugOverride": true,
    });
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path, serde_json::to_string_pretty(&content)?)?;
    debug_runtime_pointers(app).await
}

fn chrono_like_timestamp() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn start_separation(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing taskId".into()))?
        .to_string();
    session_log::append(
        &app,
        "INFO",
        "task.start_requested",
        vec![("kind", "separation".to_string()), ("taskId", task_id.clone())],
    );
    spawn_worker_background(app, state, "infer", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn start_workflow_inference(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing taskId".into()))?
        .to_string();
    session_log::append(
        &app,
        "INFO",
        "task.start_requested",
        vec![("kind", "workflow".to_string()), ("taskId", task_id.clone())],
    );
    spawn_worker_background(app, state, "infer_workflow", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn get_app_paths(app: AppHandle) -> AppResult<storage::AppPathsPayload> {
    session_log::append(&app, "DEBUG", "app.paths_requested", Vec::new());
    storage::app_paths_payload(&app)
}

#[tauri::command]
pub async fn load_app_store(app: AppHandle, name: String) -> AppResult<Value> {
    session_log::append(&app, "DEBUG", "app.store.load", vec![("name", name.clone())]);
    tauri::async_runtime::spawn_blocking(move || storage::read_app_store(&app, &name))
        .await
        .map_err(|error| AppError::Worker(format!("Failed to load app store: {error}")))?
}

#[tauri::command]
pub async fn save_app_store(app: AppHandle, name: String, data: Value) -> AppResult<()> {
    if name == "workflow-state" {
        return Err(AppError::Worker("workflow-state requires mutate_workflow_store".into()));
    }
    if name == "plugin-tools" {
        return Err(AppError::Worker("plugin-tools requires save_plugin_tool_settings".into()));
    }
    if name == "plugin-source" {
        return Err(AppError::Worker("plugin-source requires debug_save_plugin_source".into()));
    }
    session_log::append(
        &app,
        "DEBUG",
        "app.store.save",
        vec![("name", name.clone()), ("valueType", value_type(&data).to_string())],
    );
    let developer_mode = (name == "app-settings")
        .then(|| data.get("developerMode").and_then(Value::as_bool) == Some(true));
    tauri::async_runtime::spawn_blocking(move || storage::write_app_store(&app, &name, &data))
        .await
        .map_err(|error| AppError::Worker(format!("Failed to save app store: {error}")))??;
    if let Some(enabled) = developer_mode {
        session_log::set_developer_mode(enabled);
    }
    Ok(())
}

#[tauri::command]
pub async fn mutate_workflow_store(
    app: AppHandle,
    window: tauri::WebviewWindow,
    editors: State<'_, WorkflowEditors>,
    payload: Value,
) -> AppResult<Value> {
    session_log::append(
        &app,
        "DEBUG",
        "workflow.store.mutate",
        vec![(
            "action",
            payload
                .get("action")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
        )],
    );
    // Ownership validation, persistence, and first-save identity adoption are
    // one operation. Opening a second editor cannot slip between those steps.
    let (mut response, changed, snapshot) = {
        let mut registry = editors.registry();
        let (response, changed) = registry.mutate(window.label(), &payload, || {
            storage::mutate_workflow_store(&app, &payload)
        })?;
        (response, changed, registry.snapshot())
    };
    response["editorSnapshot"] = serde_json::to_value(&snapshot)?;
    if let Some(snapshot) = changed {
        workflow_editors::emit_snapshot(&app, &snapshot);
    }
    Ok(response)
}

#[tauri::command]
pub fn get_workflow_editors(editors: State<'_, WorkflowEditors>) -> RegistrySnapshot {
    editors.registry().snapshot()
}

fn value_type(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "bool",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn editor_projects_root(app: &AppHandle) -> AppResult<PathBuf> {
    storage::editor_projects_dir(app)
}

fn safe_file_name(value: &str) -> String {
    let name: String = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = name.trim_matches('_');
    if trimmed.is_empty() {
        "project".to_string()
    } else {
        trimmed.chars().take(96).collect()
    }
}

fn validate_editor_project_id(project_id: &str) -> AppResult<&str> {
    if project_id.is_empty()
        || matches!(project_id, "." | "..")
        || project_id.ends_with('.')
        || safe_file_name(project_id) != project_id
    {
        return Err(AppError::Worker("invalid editor project id".into()));
    }
    Ok(project_id)
}

fn editor_project_dir(app: &AppHandle, project_id: &str) -> AppResult<PathBuf> {
    Ok(editor_projects_root(app)?.join(validate_editor_project_id(project_id)?))
}

fn editor_project_id_for_task_id(task_id: &str) -> String {
    format!("edit_{}", safe_file_name(task_id))
}

fn editor_project_ids_for_task_ids(task_ids: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    task_ids
        .iter()
        .map(|task_id| task_id.trim())
        .filter(|task_id| !task_id.is_empty())
        .map(editor_project_id_for_task_id)
        .filter(|project_id| seen.insert(project_id.clone()))
        .collect()
}

fn editor_project_path(app: &AppHandle, project_id: &str) -> AppResult<PathBuf> {
    Ok(editor_project_dir(app, project_id)?.join("project.json"))
}

fn editor_recordings_dir(app: &AppHandle, project_id: &str) -> AppResult<PathBuf> {
    Ok(editor_project_dir(app, project_id)?.join("recordings"))
}

fn validate_recording_id(recording_id: &str) -> AppResult<&str> {
    if recording_id.starts_with("recording_")
        && recording_id.len() <= 96
        && safe_file_name(recording_id) == recording_id
    {
        Ok(recording_id)
    } else {
        Err(AppError::Worker("invalid recording id".into()))
    }
}

fn pcm_wav_header(data_len: u32, sample_rate: u32, channels: u16) -> AppResult<[u8; 44]> {
    if !(8_000..=192_000).contains(&sample_rate) || !(1..=2).contains(&channels) {
        return Err(AppError::Worker("invalid recording audio format".into()));
    }
    let byte_rate = sample_rate
        .checked_mul(channels as u32)
        .and_then(|value| value.checked_mul(2))
        .ok_or_else(|| AppError::Worker("recording audio format is too large".into()))?;
    let riff_size = data_len
        .checked_add(36)
        .ok_or_else(|| AppError::Worker("recording is too large".into()))?;
    let block_align = channels * 2;
    let mut header = [0u8; 44];
    header[0..4].copy_from_slice(b"RIFF");
    header[4..8].copy_from_slice(&riff_size.to_le_bytes());
    header[8..12].copy_from_slice(b"WAVE");
    header[12..16].copy_from_slice(b"fmt ");
    header[16..20].copy_from_slice(&16u32.to_le_bytes());
    header[20..22].copy_from_slice(&1u16.to_le_bytes());
    header[22..24].copy_from_slice(&channels.to_le_bytes());
    header[24..28].copy_from_slice(&sample_rate.to_le_bytes());
    header[28..32].copy_from_slice(&byte_rate.to_le_bytes());
    header[32..34].copy_from_slice(&block_align.to_le_bytes());
    header[34..36].copy_from_slice(&16u16.to_le_bytes());
    header[36..40].copy_from_slice(b"data");
    header[40..44].copy_from_slice(&data_len.to_le_bytes());
    Ok(header)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorRecordingHandle {
    recording_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorRecordingResult {
    path: String,
    name: String,
    duration: f64,
    sample_rate: u32,
    channels: u16,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorProjectCleanupResult {
    deleted_project_ids: Vec<String>,
    missing_project_ids: Vec<String>,
    blocked_project_ids: Vec<String>,
    failed_project_ids: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanedEditorProject {
    project_id: String,
    source_task_id: String,
    name: String,
}

fn editor_project_directory_exists(directory: &Path) -> std::io::Result<bool> {
    match std::fs::symlink_metadata(directory) {
        Ok(metadata) if metadata.is_dir() && !is_link_metadata(&metadata) => Ok(true),
        Ok(_) => Err(std::io::Error::other("Invalid editor project directory")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

// The manifest keeps a project discoverable and proves ownership if cleanup needs a retry.
fn remove_owned_editor_project(directory: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        if entry.file_name() == "project.json" {
            continue;
        }
        let kind = entry.file_type()?;
        #[cfg(windows)]
        if std::os::windows::fs::FileTypeExt::is_symlink_dir(&kind) {
            std::fs::remove_dir(entry.path())?;
            continue;
        }
        if kind.is_dir() {
            std::fs::remove_dir_all(entry.path())?;
        } else {
            std::fs::remove_file(entry.path())?;
        }
    }
    // Standalone deletion can also finish a directory left by an older partial cleanup.
    match std::fs::remove_file(directory.join("project.json")) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    std::fs::remove_dir(directory)
}

fn remove_editor_project_dirs(root: &Path, project_ids: &[String], task_ids: &[String]) -> EditorProjectCleanupResult {
    let task_ids: std::collections::HashSet<&str> = task_ids.iter().map(|task_id| task_id.trim()).filter(|task_id| !task_id.is_empty()).collect();
    remove_matching_editor_projects(root, project_ids, |_, owner| task_ids.contains(owner))
}

fn remove_matching_editor_projects(
    root: &Path,
    project_ids: &[String],
    matches_owner: impl Fn(&str, &str) -> bool,
) -> EditorProjectCleanupResult {
    let mut result = EditorProjectCleanupResult::default();
    for project_id in project_ids {
        if validate_editor_project_id(project_id).is_err() {
            result.failed_project_ids.push(project_id.clone());
            continue;
        }
        let project_dir = root.join(project_id);
        match editor_project_directory_exists(&project_dir) {
            Ok(true) => {}
            Ok(false) => {
                result.missing_project_ids.push(project_id.clone());
                continue;
            }
            Err(_) => {
                result.failed_project_ids.push(project_id.clone());
                continue;
            }
        }
        let project_path = project_dir.join("project.json");
        let project = std::fs::symlink_metadata(&project_path)
            .ok()
            .filter(|metadata| metadata.is_file() && !is_link_metadata(metadata))
            .and_then(|_| std::fs::read_to_string(&project_path).ok())
            .and_then(|content| serde_json::from_str::<Value>(&content).ok());
        let owned = project.as_ref().is_some_and(|project| {
            project.get("id").and_then(Value::as_str) == Some(project_id.as_str())
                && project.get("sourceTaskId").and_then(Value::as_str)
                    .is_some_and(|task_id| !task_id.is_empty() && matches_owner(project_id, task_id))
        });
        if !owned {
            result.failed_project_ids.push(project_id.clone());
            continue;
        }
        match remove_owned_editor_project(&project_dir) {
            Ok(()) => result.deleted_project_ids.push(project_id.clone()),
            Err(_) => result.failed_project_ids.push(project_id.clone()),
        }
    }
    result
}

fn open_editor_project_ids(app: &AppHandle, project_ids: &[String]) -> Vec<String> {
    project_ids
        .iter()
        .filter(|project_id| {
            let label = format!("editor-{}", safe_file_name(project_id));
            app.get_webview_window(&label).is_some()
        })
        .cloned()
        .collect()
}

fn orphaned_editor_projects(
    root: &Path,
    active_task_ids: &[String],
) -> AppResult<Vec<OrphanedEditorProject>> {
    let active_task_ids: std::collections::HashSet<&str> = active_task_ids
        .iter()
        .map(|task_id| task_id.trim())
        .filter(|task_id| !task_id.is_empty())
        .collect();
    if !root.is_dir() {
        return Ok(Vec::new());
    }

    let mut projects = Vec::new();
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let project_id = entry.file_name().to_string_lossy().to_string();
        let project_path = entry.path().join("project.json");
        let Ok(content) = std::fs::read_to_string(project_path) else {
            continue;
        };
        let Ok(project) = serde_json::from_str::<Value>(&content) else {
            continue;
        };
        let Some(source_task_id) = project
            .get("sourceTaskId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|source_task_id| !source_task_id.is_empty())
        else {
            continue;
        };
        if active_task_ids.contains(source_task_id) {
            continue;
        }
        let name = project
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or(&project_id)
            .to_string();
        projects.push(OrphanedEditorProject {
            project_id,
            source_task_id: source_task_id.to_string(),
            name,
        });
    }
    projects.sort_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.project_id.cmp(&right.project_id))
    });
    Ok(projects)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorProjectSummary {
    id: String,
    name: String,
    source_task_id: Option<String>,
    source_result_dir: Option<String>,
    created_at: u64,
    updated_at: u64,
    #[serde(rename = "type")]
    project_type: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedEditorAsset {
    path: String,
    name: String,
    origin_kind: String,
    origin_root: Option<String>,
    relative_path: Option<String>,
    missing: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportEditorAssetsResult {
    pub files: Vec<LinkedEditorAsset>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelinkEditorSourcesResult {
    pub project: Value,
    pub relinked: usize,
    pub unresolved: Vec<String>,
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or_default()
}

fn file_name_from_path(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(path)
        .to_string()
}

fn stem_from_path(path: &str) -> String {
    if let Some(stem) = Path::new(path).file_stem().and_then(|value| value.to_str()) {
        stem.to_string()
    } else {
        file_name_from_path(path)
    }
}

fn summary_from_project_value(project: &Value, fallback_id: &str) -> EditorProjectSummary {
    let id = project
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(fallback_id)
        .to_string();
    let source_task_id = project
        .get("sourceTaskId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty());
    let source_result_dir = project
        .get("sourceResultDir")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty());
    let project_type = if source_task_id.is_some() || source_result_dir.is_some() {
        "task"
    } else {
        "blank"
    }
    .to_string();

    EditorProjectSummary {
        id: id.clone(),
        name: project
            .get("name")
            .and_then(Value::as_str)
            .filter(|value| !value.trim().is_empty())
            .unwrap_or("Untitled Project")
            .to_string(),
        source_task_id,
        source_result_dir,
        created_at: project
            .get("createdAt")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        updated_at: project
            .get("updatedAt")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        project_type,
    }
}

fn stem_rank(stem: &str) -> usize {
    let lower = stem.to_ascii_lowercase();
    if lower.contains("vocal") || lower.contains("voice") {
        0
    } else if lower.contains("instrument")
        || lower.contains("accompaniment")
        || lower.contains("karaoke")
    {
        1
    } else if lower.contains("drum") {
        2
    } else if lower.contains("bass") {
        3
    } else if lower.contains("other") {
        4
    } else {
        9
    }
}

fn write_editor_project(app: &AppHandle, project: &Value) -> AppResult<Value> {
    let project_id = project
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing editor project id".into()))?;
    let dir = editor_project_dir(app, project_id)?;
    storage::write_editor_project_file(&dir.join("project.json"), project)?;
    session_log::record_editor_project(project);
    Ok(project.clone())
}


#[tauri::command]
pub async fn close_current_window(window: tauri::WebviewWindow) -> AppResult<()> {
    window
        .destroy()
        .map_err(|error| AppError::Worker(error.to_string()))
}

#[tauri::command]
pub async fn minimize_current_window(window: tauri::WebviewWindow) -> AppResult<()> {
    window
        .minimize()
        .map_err(|error| AppError::Worker(error.to_string()))
}

#[tauri::command]
pub async fn toggle_maximize_current_window(window: tauri::WebviewWindow) -> AppResult<bool> {
    let maximized = window
        .is_maximized()
        .map_err(|error| AppError::Worker(error.to_string()))?;
    if maximized {
        window
            .unmaximize()
            .map_err(|error| AppError::Worker(error.to_string()))?;
        Ok(false)
    } else {
        window
            .maximize()
            .map_err(|error| AppError::Worker(error.to_string()))?;
        Ok(true)
    }
}

#[tauri::command]
pub async fn is_current_window_maximized(window: tauri::WebviewWindow) -> AppResult<bool> {
    window
        .is_maximized()
        .map_err(|error| AppError::Worker(error.to_string()))
}

#[tauri::command]
pub async fn start_drag_current_window(window: tauri::WebviewWindow) -> AppResult<()> {
    window
        .start_dragging()
        .map_err(|error| AppError::Worker(error.to_string()))
}

#[tauri::command]
pub async fn open_workflow_node_editor_window(
    app: AppHandle,
    editors: State<'_, WorkflowEditors>,
    payload: Value,
) -> AppResult<Value> {
    open_workflow_editor_window(app, editors, payload, WorkflowEditorKind::Advanced).await
}

#[tauri::command]
pub async fn open_workflow_simple_editor_window(
    app: AppHandle,
    editors: State<'_, WorkflowEditors>,
    payload: Value,
) -> AppResult<Value> {
    open_workflow_editor_window(app, editors, payload, WorkflowEditorKind::Simple).await
}

async fn open_workflow_editor_window(
    app: AppHandle,
    editors: State<'_, WorkflowEditors>,
    payload: Value,
    kind: WorkflowEditorKind,
) -> AppResult<Value> {
    let _application_access = crate::python::worker::acquire_application_operation()?;
    let _creation_guard = editors.creation_gate.lock().await;
    let workflow_id = payload
        .get("workflowId")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("")
        .to_string();
    let new_workflow = payload
        .get("newWorkflow")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let (prefix, route, title) = match kind {
        WorkflowEditorKind::Simple => (
            "workflow-simple-editor",
            "workflow-simple-editor",
            "Pymss Studio Simple Workflow Editor",
        ),
        WorkflowEditorKind::Advanced => (
            "workflow-node-editor",
            "workflow-node-editor",
            "Pymss Studio Workflow Node Editor",
        ),
    };
    let base_label = if workflow_id.is_empty() {
        format!("{prefix}-new")
    } else {
        format!("{prefix}-{}", safe_file_name(&workflow_id))
    };
    // Window labels remain fixed after saving a new workflow or a copy. An
    // occupied old label must not cause a different workflow to be reused.
    let (label, snapshot) = loop {
        let existing = editors.registry().editor_for_request(&workflow_id, kind);
        if let Some(existing) = existing {
            if let Some(window) = app.get_webview_window(&existing.label) {
                let snapshot = {
                    let registry = editors.registry();
                    if registry.editor_for_request(&workflow_id, kind).as_ref() != Some(&existing) {
                        continue;
                    }
                    registry.snapshot()
                };
                let _ = window.unminimize();
                let _ = window.set_focus();
                return Ok(serde_json::json!({
                    "workflowId": existing.workflow_id,
                    "label": existing.label,
                    "kind": existing.kind,
                    "opened": true,
                    "reused": true,
                    "editorSnapshot": snapshot,
                }));
            }
            let changed = editors.registry().release(&existing.label);
            if let Some(snapshot) = changed {
                workflow_editors::emit_snapshot(&app, &snapshot);
            }
            continue;
        }

        let mut sequence = 0u64;
        let label = loop {
            let base = if sequence == 0 {
                base_label.clone()
            } else {
                format!("{base_label}-{sequence}")
            };
            let candidate = editors.registry().next_available_label(&base);
            if app.get_webview_window(&candidate).is_none() {
                break candidate;
            }
            sequence += 1;
        };
        let snapshot = {
            let mut registry = editors.registry();
            // A first save can adopt this ID after our initial lookup.
            if registry.editor_for_request(&workflow_id, kind).is_some() {
                continue;
            }
            registry.reserve(&label, &workflow_id, kind)?
        };
        break (label, snapshot);
    };
    workflow_editors::emit_snapshot(&app, &snapshot);

    let url = if workflow_id.is_empty() {
        if new_workflow {
            format!("index.html#/{route}?new=1")
        } else {
            format!("index.html#/{route}")
        }
    } else {
        let encoded_id: String = url::form_urlencoded::byte_serialize(workflow_id.as_bytes()).collect();
        format!("index.html#/{route}?workflowId={encoded_id}")
    };
    let result = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(1440.0, 900.0)
        .min_inner_size(1180.0, 720.0)
        .resizable(true)
        .minimizable(true)
        .maximizable(true)
        .closable(true)
        .decorations(cfg!(target_os = "macos"))
        .visible(false)
        .focused(true)
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = window.show();
                let _ = window.set_focus();
            }
        })
        .build();
    if let Err(error) = result {
        let changed = editors.registry().release(&label);
        if let Some(snapshot) = changed {
            workflow_editors::emit_snapshot(&app, &snapshot);
        }
        return Err(AppError::Worker(error.to_string()));
    }
    // The page may have acquired a formal ID or already closed while build()
    // returned. Read its current ownership; do not restore the initial entry.
    let snapshot = editors.registry().snapshot();
    let current_workflow_id = snapshot.editors.iter()
        .find(|editor| editor.label == label)
        .map(|editor| editor.workflow_id.as_str())
        .unwrap_or(&workflow_id);
    Ok(serde_json::json!({
        "workflowId": current_workflow_id,
        "label": label,
        "kind": kind,
        "opened": true,
        "reused": false,
        "editorSnapshot": snapshot,
    }))
}

#[tauri::command]
pub async fn open_editor_window(
    app: AppHandle,
    editors: State<'_, WorkflowEditors>,
    payload: Value,
) -> AppResult<Value> {
    let project_id = payload
        .get("projectId")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing projectId".into()))?
        .to_string();
    validate_editor_project_id(&project_id)?;
    let _application_access = crate::python::worker::acquire_application_operation()?;
    let _creation_guard = editors.creation_gate.lock().await;
    let label = format!("editor-{project_id}");
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(
            serde_json::json!({ "projectId": project_id, "label": label, "opened": true, "reused": true }),
        );
    }

    let encoded_id: String = url::form_urlencoded::byte_serialize(project_id.as_bytes()).collect();
    let encoded_label: String = url::form_urlencoded::byte_serialize(label.as_bytes()).collect();
    let url = format!("index.html#/editor?projectId={encoded_id}&windowLabel={encoded_label}");
    WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title("Pymss Studio Editor")
        .inner_size(1440.0, 900.0)
        .min_inner_size(1180.0, 720.0)
        .resizable(true)
        .minimizable(true)
        .maximizable(true)
        .closable(true)
        .decorations(cfg!(target_os = "macos"))
        .visible(false)
        .focused(true)
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Finished {
                let _ = window.show();
                let _ = window.set_focus();
            }
        })
        .build()
        .map_err(|error| AppError::Worker(error.to_string()))?;
    Ok(
        serde_json::json!({ "projectId": project_id, "label": label, "opened": true, "reused": false }),
    )
}

#[tauri::command]
pub async fn create_editor_project_from_task(app: AppHandle, payload: Value) -> AppResult<Value> {
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing taskId".into()))?;

    let input = payload
        .get("input")
        .and_then(Value::as_str)
        .unwrap_or("Untitled");
    let output_dir = payload
        .get("outputDir")
        .and_then(Value::as_str)
        .unwrap_or("");
    let outputs = payload
        .get("outputs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut paths: Vec<(String, String)> = outputs
        .iter()
        .filter_map(|item| {
            let path = item.get("path").and_then(Value::as_str)?;
            let stem = item
                .get("stem")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| stem_from_path(path));
            Some((stem, path.to_string()))
        })
        .collect();

    if paths.is_empty() && !output_dir.is_empty() {
        let scanned = scan_audio_paths(vec![output_dir.to_string()]).await?;
        paths = scanned
            .files
            .into_iter()
            .map(|path| (stem_from_path(&path), path))
            .collect();
    }
    paths.sort_by(|a, b| {
        stem_rank(&a.0)
            .cmp(&stem_rank(&b.0))
            .then_with(|| a.0.cmp(&b.0))
    });

    let project_id = editor_project_id_for_task_id(task_id);
    let timestamp = now_millis();
    let output_root = if output_dir.trim().is_empty() {
        None
    } else {
        Some(PathBuf::from(output_dir))
    };

    let linked_paths: Vec<(String, LinkedEditorAsset)> = paths
        .into_iter()
        .map(|(stem, path)| {
            let source_path = PathBuf::from(&path);
            let relative = output_root
                .as_ref()
                .and_then(|root| source_path.strip_prefix(root).ok());
            (
                stem,
                linked_asset_from_path(
                    &source_path,
                    "task-result",
                    output_root.as_deref(),
                    relative,
                ),
            )
        })
        .collect();

    let sources: Vec<Value> = linked_paths
        .iter()
        .enumerate()
        .map(|(index, (stem, asset))| {
            serde_json::json!({
                "id": format!("source_{}_{}", index, safe_file_name(stem)),
                "role": "stem",
                "stemKey": stem,
                "path": asset.path,
                "name": asset.name,
                "duration": 0,
                "sampleRate": 0,
                "channels": 0,
                "peaksPath": Value::Null,
                "peaks": [],
                "originKind": asset.origin_kind,
                "originRoot": asset.origin_root,
                "relativePath": asset.relative_path,
                "missing": asset.missing,
            })
        })
        .collect();
    let tracks: Vec<Value> = linked_paths
        .iter()
        .enumerate()
        .map(|(index, (stem, _))| {
            serde_json::json!({
                "id": format!("track_{}", index),
                "sourceId": format!("source_{}_{}", index, safe_file_name(stem)),
                "role": "stem",
                "name": stem,
                "autoName": true,
                "color": Value::Null,
                "volume": 1,
                "muted": false,
                "solo": false,
                "fadeIn": 0,
                "fadeOut": 0
            })
        })
        .collect();

    let project = serde_json::json!({
        "version": 2,
        "id": project_id,
        "name": file_name_from_path(input),
        "sourceTaskId": task_id,
        "sourceResultDir": output_dir,
        "masterVolume": 1,
        "sources": sources,
        "tracks": tracks,
        "createdAt": timestamp,
        "updatedAt": timestamp
    });
    write_editor_project(&app, &project)
}

#[tauri::command]
pub async fn list_editor_projects(app: AppHandle) -> AppResult<Vec<EditorProjectSummary>> {
    let root = editor_projects_root(&app)?;
    std::fs::create_dir_all(&root)?;

    let mut items = Vec::new();
    for entry in std::fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }

        let fallback_id = entry.file_name().to_string_lossy().to_string();
        let project_path = entry.path().join("project.json");
        if !project_path.is_file() {
            continue;
        }

        let content = match std::fs::read_to_string(&project_path) {
            Ok(content) => content,
            Err(_) => continue,
        };
        let project: Value = match serde_json::from_str(&content) {
            Ok(project) => project,
            Err(_) => continue,
        };
        items.push(summary_from_project_value(&project, &fallback_id));
    }

    items.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(items)
}

#[tauri::command]
pub async fn create_blank_editor_project(app: AppHandle, payload: Value) -> AppResult<Value> {
    let custom_name = payload
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let locale = payload
        .get("locale")
        .and_then(Value::as_str)
        .unwrap_or("zh-CN");
    let default_name = if locale == "en" {
        "Untitled Blank Project"
    } else {
        "未命名空工程"
    };
    let timestamp = now_millis() as u64;
    let project_id = format!("edit_blank_{}", timestamp);
    let project = serde_json::json!({
        "version": 2,
        "id": project_id,
        "name": custom_name.unwrap_or(default_name),
        "masterVolume": 1,
        "sources": [],
        "tracks": [],
        "createdAt": timestamp,
        "updatedAt": timestamp
    });
    write_editor_project(&app, &project)
}

#[tauri::command]
pub async fn delete_editor_project(app: AppHandle, project_id: String) -> AppResult<bool> {
    let label = format!("editor-{}", safe_file_name(&project_id));
    if app.get_webview_window(&label).is_some() {
        return Err(AppError::Worker("请先关闭该工程窗口后再删除".into()));
    }

    delete_single_editor_project(&editor_project_dir(&app, &project_id)?)
}

fn delete_single_editor_project(project_dir: &Path) -> AppResult<bool> {
    if !editor_project_directory_exists(project_dir)? {
        return Ok(false);
    }
    remove_owned_editor_project(project_dir)?;
    Ok(true)
}

#[tauri::command]
pub async fn delete_editor_projects_for_tasks(
    app: AppHandle,
    task_ids: Vec<String>,
) -> AppResult<EditorProjectCleanupResult> {
    let project_ids = editor_project_ids_for_task_ids(&task_ids);
    let blocked_project_ids = open_editor_project_ids(&app, &project_ids);
    if !blocked_project_ids.is_empty() {
        return Ok(EditorProjectCleanupResult {
            blocked_project_ids,
            ..EditorProjectCleanupResult::default()
        });
    }

    let root = editor_projects_root(&app)?;
    Ok(remove_editor_project_dirs(&root, &project_ids, &task_ids))
}

#[tauri::command]
pub async fn list_open_editor_projects_for_tasks(
    app: AppHandle,
    task_ids: Vec<String>,
) -> AppResult<Vec<String>> {
    let project_ids = editor_project_ids_for_task_ids(&task_ids);
    Ok(open_editor_project_ids(&app, &project_ids))
}

#[tauri::command]
pub async fn list_orphaned_editor_projects(
    app: AppHandle,
    active_task_ids: Vec<String>,
) -> AppResult<Vec<OrphanedEditorProject>> {
    let root = editor_projects_root(&app)?;
    orphaned_editor_projects(&root, &active_task_ids)
}

// A previously unreadable manifest may become visible after the confirmation dialog opens.
// Limit deletion to the confirmed (project, task) pairs, then check each manifest at removal.
fn remove_confirmed_orphaned_projects(
    root: &Path,
    confirmed: &std::collections::HashMap<String, String>,
    active_task_ids: &[String],
    open_projects: impl FnOnce(&[String]) -> Vec<String>,
) -> EditorProjectCleanupResult {
    let active: std::collections::HashSet<_> = active_task_ids.iter().map(|id| id.trim()).collect();
    let project_ids: Vec<_> = confirmed.iter()
        .filter(|(_, owner)| !active.contains(owner.as_str()))
        .map(|(id, _)| id.clone())
        .collect();
    let blocked_project_ids = open_projects(&project_ids);
    if !blocked_project_ids.is_empty() {
        return EditorProjectCleanupResult {
            blocked_project_ids,
            ..EditorProjectCleanupResult::default()
        };
    }
    remove_matching_editor_projects(root, &project_ids, |id, owner| {
        confirmed.get(id).is_some_and(|expected| expected == owner)
    })
}

#[tauri::command]
pub async fn delete_orphaned_editor_projects(
    app: AppHandle,
    active_task_ids: Vec<String>,
    confirmed_projects: std::collections::HashMap<String, String>,
) -> AppResult<EditorProjectCleanupResult> {
    let root = editor_projects_root(&app)?;
    Ok(remove_confirmed_orphaned_projects(&root, &confirmed_projects, &active_task_ids, |ids| {
        open_editor_project_ids(&app, ids)
    }))
}

#[tauri::command]
pub async fn scan_editor_assets(paths: Vec<String>) -> AppResult<ScanAudioPathsResult> {
    scan_audio_paths(paths).await
}

#[tauri::command]
pub async fn import_editor_assets(
    _app: AppHandle,
    _project_id: String,
    paths: Vec<String>,
) -> AppResult<ImportEditorAssetsResult> {
    let mut imported = Vec::new();
    let mut warnings = Vec::new();
    for raw in paths {
        let target = PathBuf::from(&raw);
        if target.is_file() {
            if is_audio_file(&target) {
                let origin_root = target.parent().map(PathBuf::from);
                imported.push(linked_asset_from_path(
                    &target,
                    "external",
                    origin_root.as_deref(),
                    target.file_name().map(Path::new),
                ));
            } else {
                warnings.push(format!("unsupported file: {}", target.display()));
            }
            continue;
        }

        if target.is_dir() {
            let scanned = scan_audio_paths(vec![raw.clone()]).await?;
            warnings.extend(scanned.warnings);
            for file in scanned.files {
                let file_path = PathBuf::from(&file);
                let relative = file_path.strip_prefix(&target).ok();
                imported.push(linked_asset_from_path(
                    &file_path,
                    "external",
                    Some(target.as_path()),
                    relative,
                ));
            }
            continue;
        }

        warnings.push(format!("path not found: {}", raw));
    }
    imported.sort_by(|a, b| normalize_path_key(&a.path).cmp(&normalize_path_key(&b.path)));
    imported.dedup_by(|a, b| normalize_path_key(&a.path) == normalize_path_key(&b.path));
    Ok(ImportEditorAssetsResult { files: imported, warnings })
}

#[tauri::command]
pub async fn get_audio_metadata(app: AppHandle, payload: Value) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        run_worker_with_payload(&app, "audio_metadata", Some(payload))
    })
    .await
    .map_err(|error| AppError::Worker(format!("Failed to get audio metadata: {error}")))?
}

const EDITOR_PREVIEW_CHUNK_SECONDS: u64 = 4;

fn decode_editor_preview_chunk(ffmpeg: &Path, path: &Path, index: u64, sample_rate: u32, channels: u32) -> AppResult<Vec<u8>> {
    if !(8_000..=192_000).contains(&sample_rate) || !(1..=2).contains(&channels) || index > 216_000 {
        return Err(AppError::Worker("Invalid preview chunk parameters".into()));
    }
    if !path.is_absolute() || !path.is_file() {
        return Err(AppError::Worker("Preview audio file is unavailable".into()));
    }
    let mut command = Command::new(ffmpeg);
    let start = index * EDITOR_PREVIEW_CHUNK_SECONDS;
    let warm_start = start.saturating_sub(1);
    // Warm compressed decoders before the boundary, preserve original stream
    // timestamps, and trim there. A direct input seek can discard AAC priming
    // samples twice or begin MP3 decoding without its previous-frame state.
    command.args(["-nostdin", "-v", "error", "-threads", "1", "-copyts", "-start_at_zero"]);
    // Even an input seek to zero can reapply MP4/AAC priming. The first chunk
    // must follow the normal decode path from the beginning.
    if start > 0 { command.arg("-ss").arg(warm_start.to_string()); }
    command.arg("-i").arg(path)
        .args(["-map", "0:a:0", "-vn", "-af"])
        // Reset the warmup window's timestamps before resampling, keeping its
        // phase on the same sample grid as a full decode (including MP4/AAC).
        // Trim AFTER resampling so both boundaries retain neighboring samples.
        .arg(format!("atrim=start={warm_start},asetpts=PTS-{warm_start}/TB,aresample={sample_rate}:first_pts=0,atrim=start={}:duration={EDITOR_PREVIEW_CHUNK_SECONDS},asetpts=PTS-STARTPTS", start - warm_start))
        .arg("-t").arg(EDITOR_PREVIEW_CHUNK_SECONDS.to_string())
        .arg("-ar").arg(sample_rate.to_string())
        .arg("-ac").arg(channels.to_string())
        .args(["-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command.output()?;
    if !output.status.success() {
        return Err(AppError::Worker(format!("Preview decode failed: {}", String::from_utf8_lossy(&output.stderr))));
    }
    let frame_bytes = channels as usize * 4;
    let limit = EDITOR_PREVIEW_CHUNK_SECONDS as usize * sample_rate as usize * frame_bytes;
    if output.stdout.len() > limit || output.stdout.len() % frame_bytes != 0 {
        return Err(AppError::Worker("Invalid decoded preview chunk".into()));
    }
    Ok(output.stdout)
}

#[tauri::command]
pub async fn editor_preview_chunk(app: AppHandle, path: String, index: u64, sample_rate: u32, channels: u32) -> AppResult<tauri::ipc::Response> {
    let ffmpeg_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    let ffmpeg = bundled_bin_dirs(&app)?.into_iter()
        .map(|dir| dir.join(ffmpeg_name)).find(|path| path.is_file())
        .unwrap_or_else(|| PathBuf::from(ffmpeg_name));
    let data = tauri::async_runtime::spawn_blocking(move || {
        decode_editor_preview_chunk(&ffmpeg, Path::new(&path), index, sample_rate, channels)
    }).await.map_err(|error| AppError::Worker(error.to_string()))??;
    Ok(tauri::ipc::Response::new(data))
}

#[tauri::command]
pub async fn debug_plugin_source(app: AppHandle) -> AppResult<Value> {
    require_runtime_debug_developer_mode(&app)?;
    let mut info = run_worker_with_payload(&app, "plugin_source_info", None)?;
    if let Some(object) = info.as_object_mut() {
        object.insert("settingsPath".into(), Value::String(storage::app_store_path(&app, "plugin-source")?.to_string_lossy().into_owned()));
        object.insert("override".into(), storage::read_app_store(&app, "plugin-source")?);
    }
    Ok(info)
}

#[tauri::command]
pub async fn debug_save_plugin_source(app: AppHandle, source: Value) -> AppResult<Value> {
    require_runtime_debug_developer_mode(&app)?;
    if source.to_string().len() > 8192 {
        return Err(AppError::Worker("Plugin source configuration is too large".into()));
    }
    let _access = crate::python::worker::acquire_plugin_source_update()?;
    if !source.is_null() {
        let validation = run_worker_with_payload(&app, "plugin_source_info", Some(serde_json::json!({"source": source})))?;
        if let Some(error) = validation.get("error").and_then(Value::as_str).filter(|value| !value.is_empty()) {
            return Err(AppError::Worker(error.into()));
        }
        if validation.get("available").and_then(Value::as_bool) == Some(false) {
            return Err(AppError::Worker("Plugin source is unavailable".into()));
        }
    }
    storage::write_app_store(&app, "plugin-source", &source)?;
    debug_plugin_source(app).await
}

#[tauri::command]
pub async fn network_diagnostics(app: AppHandle, payload: Option<Value>) -> AppResult<Value> {
    require_runtime_debug_developer_mode(&app)?;
    run_worker_with_payload(&app, "network_diagnostics", payload)
}

#[tauri::command]
pub async fn plugin_diagnostics(app: AppHandle, payload: Option<Value>) -> AppResult<Value> {
    require_runtime_debug_developer_mode(&app)?;
    run_worker_with_payload(&app, "plugin_diagnostics", payload)
}

#[tauri::command]
pub async fn plugin_marketplace(app: AppHandle, payload: Option<Value>) -> AppResult<Value> {
    tauri::async_runtime::spawn_blocking(move || run_worker_with_payload(&app, "plugin_marketplace", payload))
        .await.map_err(|error| AppError::Worker(error.to_string()))?
}

#[tauri::command]
pub async fn load_plugin_tool_settings(app: AppHandle, plugin_name: String, view_id: String) -> AppResult<Value> {
    storage::load_plugin_tool_settings(&app, &plugin_name, &view_id)
}

#[tauri::command]
pub async fn save_plugin_tool_settings(app: AppHandle, plugin_name: String, view_id: String, data: Value) -> AppResult<()> {
    storage::save_plugin_tool_settings(&app, &plugin_name, &view_id, &data)
}

#[tauri::command]
pub async fn manage_plugin(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let task_id = format!("plugin_manage_{}", chrono_like_timestamp());
    let mut payload = payload;
    let object = payload.as_object_mut()
        .ok_or_else(|| AppError::Worker("invalid plugin request".into()))?;
    // The frontend assigns its id before invoking, so even fast failures are correlated.
    let task_id = object.get("taskId").and_then(Value::as_str)
        .filter(|id| id.starts_with("plugin_manage_") && id.len() <= 160)
        .map(str::to_string).unwrap_or(task_id);
    object.insert("taskId".into(), Value::String(task_id.clone()));
    spawn_worker_background(app, state, "manage_plugin", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn set_plugin_view_root(root: String) -> AppResult<Value> {
    let path = std::path::PathBuf::from(root.trim());
    if path.is_absolute() {
        crate::plugin_views::set_plugins_root(path);
    }
    Ok(serde_json::json!({ "ok": true }))
}

#[tauri::command]
pub async fn list_operations(app: AppHandle) -> AppResult<Value> {
    run_worker_with_payload(&app, "list_operations", None)
}

#[tauri::command]
pub async fn describe_operation(app: AppHandle, payload: Value) -> AppResult<Value> {
    run_worker_with_payload(&app, "describe_operation", Some(payload))
}

#[tauri::command]
pub async fn list_nodes(app: AppHandle) -> AppResult<Value> {
    run_worker_with_payload(&app, "list_nodes", None)
}

#[tauri::command]
pub async fn generate_waveform_peaks(app: AppHandle, payload: Value) -> AppResult<Value> {
    let mut payload = payload;
    if let Some(object) = payload.as_object_mut() {
        if !object.contains_key("cacheDir") {
            let project_id = object
                .get("projectId")
                .and_then(Value::as_str)
                .unwrap_or("shared");
            let cache_dir = editor_project_dir(&app, project_id)?.join("peaks");
            std::fs::create_dir_all(&cache_dir)?;
            object.insert(
                "cacheDir".into(),
                Value::String(cache_dir.to_string_lossy().to_string()),
            );
        }
    }
    run_worker_with_payload(&app, "waveform_peaks", Some(payload))
}

#[tauri::command]
pub async fn save_editor_project(app: AppHandle, project: Value) -> AppResult<Value> {
    let mut project = project;
    if let Some(object) = project.as_object_mut() {
        object.insert("updatedAt".into(), Value::from(now_millis() as u64));
    }
    write_editor_project(&app, &project)
}

#[tauri::command]
pub async fn load_editor_project(app: AppHandle, project_id: String) -> AppResult<Value> {
    let path = editor_project_path(&app, &project_id)?;
    let content = std::fs::read_to_string(path)?;
    let mut project: Value = serde_json::from_str(&content)?;
    if enrich_editor_project_sources(&mut project) {
        write_editor_project(&app, &project)?;
    }
    session_log::record_editor_project(&project);
    Ok(project)
}

#[tauri::command]
pub async fn relink_editor_sources(
    app: AppHandle,
    payload: Value,
) -> AppResult<RelinkEditorSourcesResult> {
    let project_id = payload
        .get("projectId")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing projectId".into()))?;
    let source_id = payload
        .get("sourceId")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing sourceId".into()))?;
    let picked_path = payload
        .get("pickedPath")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Worker("missing pickedPath".into()))?;

    let path = editor_project_path(&app, project_id)?;
    let content = std::fs::read_to_string(&path)?;
    let mut project: Value = serde_json::from_str(&content)?;
    enrich_editor_project_sources(&mut project);

    let sources = project
        .get_mut("sources")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| AppError::Worker("editor project has no sources".into()))?;
    let missing_source_ids: std::collections::HashSet<&str> = payload
        .get("missingSourceIds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    apply_live_missing_source_ids(sources, &missing_source_ids);
    let match_by_name = payload.get("matchByName").and_then(Value::as_bool).unwrap_or(false);
    let (relinked, unresolved) = relink_missing_sources(sources, source_id, picked_path, match_by_name)?;
    // The live editor verifies metadata and saves the accepted paths and clips together.
    Ok(RelinkEditorSourcesResult { project, relinked, unresolved })
}

fn apply_live_missing_source_ids(
    sources: &mut [Value],
    missing_source_ids: &std::collections::HashSet<&str>,
) {
    if missing_source_ids.is_empty() {
        return;
    }
    for source in sources.iter_mut() {
        let Some(source_object) = source.as_object_mut() else {
            continue;
        };
        if source_object
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| missing_source_ids.contains(id))
        {
            source_object.insert("missing".into(), Value::Bool(true));
        }
    }
}

fn relink_missing_sources(
    sources: &mut [Value],
    source_id: &str,
    picked_path: &str,
    match_by_name: bool,
) -> AppResult<(usize, Vec<String>)> {
    let anchor_source = sources
        .iter()
        .find(|source| source.get("id").and_then(Value::as_str) == Some(source_id))
        .cloned()
        .ok_or_else(|| AppError::Worker("source not found".into()))?;

    let anchor_relative = anchor_source.get("relativePath").and_then(Value::as_str);
    let picked_path_buf = PathBuf::from(picked_path);
    if !picked_path_buf.is_file() || !is_audio_file(&picked_path_buf) {
        return Err(AppError::Worker("selected audio file is missing or unsupported".into()));
    }

    let relink_root = derive_relink_root(&picked_path_buf, anchor_relative)
        .or_else(|| picked_path_buf.parent().map(PathBuf::from))
        .ok_or_else(|| AppError::Worker("failed to resolve relink root".into()))?;
    let mut candidates = match_by_name.then(|| bulk_relink_candidates(sources, &relink_root));
    let mut relinked = 0usize;
    let mut unresolved = Vec::new();

    for (index, source) in sources.iter_mut().enumerate() {
        let Some(source_object) = source.as_object_mut() else {
            continue;
        };
        let candidate = if let Some(candidates) = &mut candidates {
            if source_object.get("missing").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            candidates[index].take()
        } else {
            // A manually selected offline source may exist on disk but fail to decode.
            if source_object.get("id").and_then(Value::as_str) != Some(source_id) {
                continue;
            }
            Some(picked_path_buf.clone())
        };

        let Some(next_path) = candidate else {
            unresolved.push(source_object.get("id").and_then(Value::as_str).unwrap_or_default().to_string());
            continue;
        };

        source_object.insert("path".into(), Value::String(path_to_string(&next_path)));
        source_object.insert("missing".into(), Value::Bool(false));
        if let Some(relative) = relative_path_from_root(&relink_root, &next_path) {
            source_object.insert("relativePath".into(), Value::String(relative));
        }
        source_object.insert("peaksPath".into(), Value::Null);
        source_object.insert("peaks".into(), serde_json::json!([]));
        source_object.insert("channelPeaks".into(), serde_json::json!([]));
        relinked += 1;

        source_object.insert(
            "originRoot".into(),
            Value::String(path_to_string(&relink_root)),
        );

        if source_object
            .get("originKind")
            .and_then(Value::as_str)
            .unwrap_or_default()
            == "legacy"
        {
            source_object.insert("originKind".into(), Value::String("external".into()));
        }

    }

    Ok((relinked, unresolved))
}

#[tauri::command]
pub async fn editor_project_exists(app: AppHandle, project_id: String) -> AppResult<bool> {
    let path = editor_project_path(&app, &project_id)?;
    Ok(path.exists())
}

fn prepare_editor_export_payload(app: &AppHandle, mut payload: Value) -> AppResult<Value> {
    if let Some(object) = payload.as_object_mut() {
        let project_id = object
            .get("project")
            .and_then(|project| project.get("id"))
            .and_then(Value::as_str)
            .unwrap_or("shared");
        if !object.contains_key("exportDir") {
            let export_dir = editor_project_dir(&app, project_id)?.join("exports");
            std::fs::create_dir_all(&export_dir)?;
            object.insert(
                "exportDir".into(),
                Value::String(export_dir.to_string_lossy().to_string()),
            );
        }
    }
    Ok(payload)
}

#[tauri::command]
pub async fn export_editor_mix(app: AppHandle, payload: Value) -> AppResult<Value> {
    let payload = prepare_editor_export_payload(&app, payload)?;
    run_worker_with_payload(&app, "export_editor_mix", Some(payload))
}

#[tauri::command]
pub async fn start_editor_mix_export(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let payload = prepare_editor_export_payload(&app, payload)?;
    let task_id = payload
        .get("taskId")
        .or_else(|| payload.get("requestId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::Worker("missing editor export task id".into()))?
        .to_string();
    spawn_worker_background(app, state, "export_editor_mix", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

#[tauri::command]
pub async fn cancel_editor_mix_export(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    project_id: String,
    export_dir: Option<String>,
) -> AppResult<bool> {
    let directory = match export_dir
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        Some(value) => PathBuf::from(value),
        None => editor_project_dir(&app, &project_id)?.join("exports"),
    };
    if state
        .terminal_tasks
        .lock()
        .map(|terminal| terminal.contains(&task_id))
        .unwrap_or(false)
    {
        return Ok(false);
    }
    let running = state
        .tasks
        .lock()
        .map(|tasks| tasks.contains_key(&task_id))
        .unwrap_or(false);
    if !running {
        cleanup_editor_export_temp_files(&directory, &task_id);
        return Ok(false);
    }

    std::fs::create_dir_all(&directory)?;
    let cancel_path = directory.join(format!(
        ".pymss-export-{}.cancel",
        editor_export_task_token(&task_id)
    ));
    std::fs::write(&cancel_path, b"cancel")?;

    for _ in 0..200 {
        let still_running = state
            .tasks
            .lock()
            .map(|tasks| tasks.contains_key(&task_id))
            .unwrap_or(false);
        if !still_running {
            cleanup_editor_export_temp_files(&directory, &task_id);
            return Ok(true);
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }

    let cancelled = cancel_task(app.clone(), state, task_id.clone()).await;
    cleanup_editor_export_temp_files(&directory, &task_id);
    cancelled
}

#[tauri::command]
pub async fn start_operation_task(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let task_id = payload
        .get("requestId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| AppError::Worker("missing operation request id".into()))?
        .to_string();
    spawn_worker_background(app, state, "run_operation", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

async fn await_runtime_cancel_completion(
    completion: Option<std::sync::Arc<crate::python::worker::RuntimeMaintenanceCompletion>>,
) -> AppResult<()> {
    if let Some(completion) = completion {
        tauri::async_runtime::spawn_blocking(move || crate::python::worker::wait_runtime_maintenance_completion(completion))
            .await.map_err(|error| AppError::Worker(format!("Runtime cancellation completion failed: {error}")))??;
    }
    Ok(())
}

fn take_task_cancellation(state: &AppState, task_id: &str) -> Option<(crate::state::SharedChild, Vec<String>)> {
    let mut tasks = state.tasks.lock().ok()?;
    let terminal = state.terminal_tasks.lock().ok()?;
    if terminal.contains(task_id) {
        return None;
    }
    let child = tasks.remove(task_id)?;
    let mut ids = vec![task_id.to_owned()];
    // All aliases leave the registry, but a finished item already has its terminal event.
    tasks.retain(|id, registered| {
        if !std::sync::Arc::ptr_eq(registered, &child) {
            return true;
        }
        if !terminal.contains(id) {
            ids.push(id.clone());
        }
        false
    });
    drop(terminal);
    if let Ok(mut cancelled) = state.cancelled_tasks.lock() {
        cancelled.extend(ids.iter().cloned());
    }
    Some((child, ids))
}

fn filter_uncancelled_terminal_tasks(
    cancelled_task_ids: Vec<String>,
    state: &AppState,
    terminal_state: Option<&crate::python::worker::BackgroundTerminalState>,
) -> Vec<String> {
    let state_terminal = state.terminal_tasks.lock().ok();
    cancelled_task_ids
        .into_iter()
        .filter(|id| {
            !state_terminal.as_ref().is_some_and(|set| set.contains(id))
                && !terminal_state.is_some_and(|tracker| tracker.contains(id))
        })
        .collect()
}

#[tauri::command]
pub async fn cancel_task(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
) -> AppResult<bool> {
    if let Some(launch) = crate::python::worker::background_inference_launch(&task_id) {
        drop(launch.lock().await);
    }
    let requested_task_id = task_id.clone();
    let deferred_cancellation = crate::python::worker::defers_task_cancellation(&task_id);
    let runtime_completion = crate::python::worker::runtime_maintenance_completion(&task_id);
    let terminal_state = crate::python::worker::background_terminal_state(&task_id);
    if let Some((child, cancelled_task_ids)) = take_task_cancellation(&state, &task_id) {
        let terminal_for_wait = (!deferred_cancellation)
            .then(|| terminal_state.clone())
            .flatten();
        // Cooperative shutdown can wait for a whole inference chunk.
        tauri::async_runtime::spawn_blocking(move || {
            if let Some(completion) = runtime_completion {
                crate::python::worker::cancel_runtime_maintenance_worker(&task_id, child, completion)
            } else {
                let result = crate::python::worker::terminate_background_worker(&task_id, &child);
                if let Some(tracker) = terminal_for_wait {
                    tracker.wait_finished(std::time::Duration::from_millis(500));
                }
                result
            }
        })
        .await
        .map_err(|error| AppError::Worker(format!("Worker cancellation failed: {error}")))??;
        let cancelled_task_ids = filter_uncancelled_terminal_tasks(
            cancelled_task_ids,
            &state,
            terminal_state.as_deref(),
        );
        for cancelled_task_id in &cancelled_task_ids {
            // Maintenance cancellation follows worker exit and recovery.
            if deferred_cancellation {
                continue;
            }
            session_log::append(&app, "INFO", "task.cancelled", vec![("taskId", cancelled_task_id.clone()), ("message", "Task cancelled".into())]);
            let _ = app.emit(
                "pymss://worker-event",
                serde_json::json!({
                    "type": "task_cancelled",
                    "taskId": cancelled_task_id,
                    "payload": { "message": "Cancelled" }
                }),
            );
        }
        Ok(deferred_cancellation || cancelled_task_ids.iter().any(|id| id == &requested_task_id))
    } else {
        await_runtime_cancel_completion(runtime_completion).await?;
        Ok(false)
    }
}

#[tauri::command]
pub async fn pick_audio_files(app: AppHandle) -> AppResult<Vec<String>> {
    let files = app
        .dialog()
        .file()
        .add_filter(
            "Audio",
            &["wav", "mp3", "flac", "m4a", "aac", "ogg", "opus"],
        )
        .blocking_pick_files()
        .unwrap_or_default();
    Ok(files.into_iter().map(|p| p.to_string()).collect())
}

/// Pick a model weights file. Extensions mirror what pymss can actually load with `torch.load`;
/// `.safetensors` is deliberately absent because pymss has no safetensors path at all.
///
/// `title` is supplied by the caller so it can be localised, and so that back-to-back weights
/// and config dialogs are told apart by more than their file filter.
#[tauri::command]
pub async fn pick_model_weights_file(app: AppHandle, title: Option<String>) -> AppResult<Option<String>> {
    let mut builder = app
        .dialog()
        .file()
        .add_filter("Model weights", &["ckpt", "pth", "th", "pt", "bin"]);
    if let Some(title) = title.as_deref().filter(|value| !value.trim().is_empty()) {
        builder = builder.set_title(title);
    }
    Ok(builder.blocking_pick_file().map(|p| p.to_string()))
}

#[tauri::command]
pub async fn pick_model_config_file(app: AppHandle, title: Option<String>) -> AppResult<Option<String>> {
    let mut builder = app.dialog().file().add_filter("Model config", &["yaml", "yml"]);
    if let Some(title) = title.as_deref().filter(|value| !value.trim().is_empty()) {
        builder = builder.set_title(title);
    }
    Ok(builder.blocking_pick_file().map(|p| p.to_string()))
}

/// Unix interpreters and initialization scripts may have no file extension.
#[tauri::command]
pub async fn pick_external_runtime_file(
    app: AppHandle,
    title: Option<String>,
    directory: Option<String>,
) -> AppResult<Option<String>> {
    let mut builder = app.dialog().file();
    #[cfg(windows)]
    {
        builder = builder.add_filter("Python", &["exe"]);
    }
    if let Some(title) = title.as_deref().filter(|value| !value.trim().is_empty()) {
        builder = builder.set_title(title);
    }
    if let Some(directory) = directory.map(PathBuf::from).filter(|path| path.is_dir()) {
        builder = builder.set_directory(directory);
    }
    Ok(builder.blocking_pick_file().map(|p| p.to_string()))
}

#[tauri::command]
pub async fn pick_single_audio_file(app: AppHandle) -> AppResult<Option<String>> {
    Ok(app
        .dialog()
        .file()
        .add_filter(
            "Audio",
            &["wav", "mp3", "flac", "m4a", "aac", "ogg", "opus"],
        )
        .blocking_pick_file()
        .map(|p| p.to_string()))
}

fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

fn normalize_path_key(value: &str) -> String {
    if cfg!(windows) {
        value.replace('\\', "/").to_ascii_lowercase()
    } else {
        value.to_string()
    }
}

fn normalized_relative_path(path: &Path) -> Option<String> {
    let parts: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(value) => value.to_str().map(str::to_string),
            _ => None,
        })
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn relative_path_from_root(root: &Path, target: &Path) -> Option<String> {
    target
        .strip_prefix(root)
        .ok()
        .and_then(normalized_relative_path)
}

fn linked_asset_from_path(
    path: &Path,
    origin_kind: &str,
    origin_root: Option<&Path>,
    relative_path: Option<&Path>,
) -> LinkedEditorAsset {
    let relative = relative_path
        .and_then(normalized_relative_path)
        .or_else(|| origin_root.and_then(|root| relative_path_from_root(root, path)))
        .or_else(|| path.file_name().and_then(|value| value.to_str()).map(str::to_string));
    LinkedEditorAsset {
        path: path_to_string(path),
        name: file_name_from_path(&path_to_string(path)),
        origin_kind: origin_kind.to_string(),
        origin_root: origin_root.map(path_to_string),
        relative_path: relative,
        missing: !path.is_file(),
    }
}

fn detect_editor_source_origin(project: &Value, source: &Value) -> (String, Option<String>, Option<String>) {
    let role = source.get("role").and_then(Value::as_str).unwrap_or("reference");
    let path = source.get("path").and_then(Value::as_str).unwrap_or_default();
    let source_path = PathBuf::from(path);

    let stored_kind = source
        .get("originKind")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty());
    let stored_root = source
        .get("originRoot")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty());
    let stored_relative = source
        .get("relativePath")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|value| !value.trim().is_empty());

    if stored_kind.is_some() || stored_root.is_some() || stored_relative.is_some() {
        return (
            stored_kind.unwrap_or_else(|| if role == "stem" { "task-result" } else { "external" }.to_string()),
            stored_root,
            stored_relative.or_else(|| source_path.file_name().and_then(|value| value.to_str()).map(str::to_string)),
        );
    }

    if role == "stem" {
        if let Some(result_dir) = project
            .get("sourceResultDir")
            .and_then(Value::as_str)
            .map(PathBuf::from)
        {
            let relative = relative_path_from_root(&result_dir, &source_path)
                .or_else(|| source_path.file_name().and_then(|value| value.to_str()).map(str::to_string));
            return ("task-result".to_string(), Some(path_to_string(&result_dir)), relative);
        }
    }

    let parent = source_path.parent().map(path_to_string);
    let relative = source_path.file_name().and_then(|value| value.to_str()).map(str::to_string);
    ("legacy".to_string(), parent, relative)
}

fn enrich_editor_project_sources(project: &mut Value) -> bool {
    let project_snapshot = project.clone();
    let Some(sources) = project.get_mut("sources").and_then(Value::as_array_mut) else {
        return false;
    };

    let mut changed = false;
    for source in sources.iter_mut() {
        let Some(source_object) = source.as_object_mut() else {
            continue;
        };
        let path = source_object
            .get("path")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let source_path = PathBuf::from(&path);
        let missing = !source_path.is_file();
        if source_object.get("missing").and_then(Value::as_bool) != Some(missing) {
            source_object.insert("missing".into(), Value::Bool(missing));
            changed = true;
        }

        let source_value = Value::Object(source_object.clone());
        let (origin_kind, origin_root, relative_path) =
            detect_editor_source_origin(&project_snapshot, &source_value);

        if source_object
            .get("originKind")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .is_empty()
        {
            source_object.insert("originKind".into(), Value::String(origin_kind));
            changed = true;
        }

        if !source_object.contains_key("originRoot") {
            source_object.insert(
                "originRoot".into(),
                origin_root.map(Value::String).unwrap_or(Value::Null),
            );
            changed = true;
        }

        if !source_object.contains_key("relativePath") {
            source_object.insert(
                "relativePath".into(),
                relative_path.map(Value::String).unwrap_or(Value::Null),
            );
            changed = true;
        }
    }

    changed
}

fn source_relative_parts(relative_path: &str) -> Vec<String> {
    relative_path
        .split(['/', '\\'])
        .filter(|part| !part.trim().is_empty())
        .map(str::to_string)
        .collect()
}

fn path_tail_matches(path: &Path, relative_path: &str) -> bool {
    let rel_parts = source_relative_parts(relative_path);
    if rel_parts.is_empty() {
        return false;
    }
    let path_parts: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(value) => value.to_str().map(str::to_string),
            _ => None,
        })
        .collect();
    if path_parts.len() < rel_parts.len() {
        return false;
    }
    let tail = &path_parts[path_parts.len() - rel_parts.len()..];
    tail.iter()
        .map(|part| part.to_ascii_lowercase())
        .eq(rel_parts.iter().map(|part| part.to_ascii_lowercase()))
}

fn derive_relink_root(picked_path: &Path, relative_path: Option<&str>) -> Option<PathBuf> {
    let relative_path = relative_path?;
    if !path_tail_matches(picked_path, relative_path) {
        return None;
    }
    let component_count = source_relative_parts(relative_path).len();
    if component_count == 0 {
        return None;
    }
    let mut cursor = picked_path.to_path_buf();
    for _ in 0..component_count {
        cursor = cursor.parent()?.to_path_buf();
    }
    Some(cursor)
}

fn build_file_name_index(root: &Path) -> std::collections::HashMap<String, Vec<PathBuf>> {
    let mut files = Vec::new();
    let mut warnings = Vec::new();
    collect_audio_files(root, &mut files, &mut warnings);
    let mut index = std::collections::HashMap::<String, Vec<PathBuf>>::new();
    for file in files {
        let path = PathBuf::from(&file);
        if let Some(name) = path.file_name().and_then(|value| value.to_str()) {
            index.entry(name.to_ascii_lowercase()).or_default().push(path);
        }
    }
    index
}

// Only components below the selected search root identify a source within the moved folder.
fn relink_tail_matches(root: &Path, candidate: &Path, relative: &str) -> bool {
    candidate.strip_prefix(root).is_ok_and(|path| path_tail_matches(path, relative))
}

fn preferred_match_by_relative_path<'a>(root: &Path, candidates: &'a [PathBuf], relative_path: Option<&str>) -> Option<&'a PathBuf> {
    let relative_path = relative_path?;
    let mut filtered = candidates.iter().filter(|path| relink_tail_matches(root, path, relative_path));
    let first = filtered.next()?;
    if filtered.next().is_some() {
        None
    } else {
        Some(first)
    }
}

// Decide ownership for the whole batch before changing any paths. A unique filename on disk
// can still be ambiguous when several independent sources have the same name.
fn bulk_relink_candidates(sources: &[Value], root: &Path) -> Vec<Option<PathBuf>> {
    use std::collections::{HashMap, HashSet};

    let files = build_file_name_index(root);
    let mut candidates = vec![None; sources.len()];
    let mut occupied = HashSet::new();
    let mut claims = HashMap::<PathBuf, Vec<usize>>::new();
    // The same directory entry may accept several spellings. Use the filesystem's
    // spelling for ownership only, and keep the user's path in the project.
    let mut resolved = HashMap::new();
    let mut file_key = |path: &Path| {
        resolved.entry(path.to_path_buf())
            .or_insert_with(|| path.canonicalize().unwrap_or_else(|_| path.to_path_buf()))
            .clone()
    };
    for (index, source) in sources.iter().enumerate() {
        let Some(previous) = source["path"].as_str() else { continue };
        if source["missing"].as_bool() != Some(true) {
            occupied.insert(file_key(Path::new(previous)));
            continue;
        }
        let relative = source["relativePath"].as_str();
        let path = build_relink_candidate(root, relative, &files).or_else(|| {
            let name = Path::new(previous).file_name()?.to_str()?.to_ascii_lowercase();
            let matches = files.get(&name)?;
            if matches.len() == 1 {
                matches.first().cloned()
            } else {
                preferred_match_by_relative_path(root, matches, relative).cloned()
            }
        });
        if let Some(path) = path {
            claims.entry(file_key(&path)).or_default().push(index);
            candidates[index] = Some(path);
        }
    }

    for (path, indices) in claims {
        if occupied.contains(&path) {
            for index in indices {
                candidates[index] = None;
            }
            continue;
        }
        if indices.len() == 1 { continue; }

        // Prefer the most specific matching relative path. A bare name only counts
        // as an exact match at the search root. Never break ties by source order.
        let mut best_depth = 0;
        let mut originals = HashSet::new();
        for &index in &indices {
            let source = &sources[index];
            let Some(candidate) = candidates[index].as_deref() else { continue };
            let depth = source["relativePath"].as_str()
                .filter(|relative| relink_tail_matches(root, candidate, relative))
                .map(|relative| source_relative_parts(relative).len())
                .filter(|&depth| depth > 1 || candidate.parent() == Some(root))
                .unwrap_or(0);
            if depth > best_depth {
                best_depth = depth;
                originals.clear();
            }
            if depth == best_depth {
                if let Some(previous) = source["path"].as_str() {
                    originals.insert(normalize_path_key(previous));
                }
            }
        }
        for index in indices {
            let original = sources[index]["path"].as_str().map(normalize_path_key);
            if originals.len() != 1 || !original.is_some_and(|key| originals.contains(&key)) {
                candidates[index] = None;
            }
        }
    }
    candidates
}

fn build_relink_candidate(
    relink_root: &Path,
    relative_path: Option<&str>,
    file_name_index: &std::collections::HashMap<String, Vec<PathBuf>>,
) -> Option<PathBuf> {
    if let Some(relative) = relative_path {
        // Join segment-by-segment so PathBuf inserts the platform separator,
        // instead of hardcoding a Windows backslash.
        let mut direct = relink_root.to_path_buf();
        for part in source_relative_parts(relative) {
            direct.push(part);
        }
        if direct.is_file() {
            return Some(direct);
        }
    }

    let file_name = relative_path
        .and_then(|value| source_relative_parts(value).last().cloned())
        .map(|value| value.to_ascii_lowercase())?;
    let candidates = file_name_index.get(&file_name)?;
    if let Some(preferred) = preferred_match_by_relative_path(relink_root, candidates, relative_path) {
        return Some(preferred.clone());
    }
    if candidates.len() == 1 {
        return candidates.first().cloned();
    }
    None
}

#[tauri::command]
pub async fn pick_media_files(app: AppHandle) -> AppResult<Vec<String>> {
    let files = app
        .dialog()
        .file()
        .add_filter(
            "Media / 媒体",
            &[
                "wav", "mp3", "flac", "m4a", "aac", "ogg", "opus", "mp4", "mkv", "mov", "avi",
                "webm", "flv",
            ],
        )
        .blocking_pick_files()
        .unwrap_or_default();
    Ok(files.into_iter().map(|p| p.to_string()).collect())
}

#[tauri::command]
pub async fn pick_input_folder(app: AppHandle) -> AppResult<Option<String>> {
    Ok(app
        .dialog()
        .file()
        .blocking_pick_folder()
        .map(|p| p.to_string()))
}

#[tauri::command]
pub async fn pick_output_folder(app: AppHandle) -> AppResult<Option<String>> {
    Ok(app
        .dialog()
        .file()
        .blocking_pick_folder()
        .map(|p| p.to_string()))
}

/// Opens a "Save As" dialog seeded with `default_name` and writes `content` to
/// the chosen path. Returns the saved path, or `None` if the user cancelled.
#[tauri::command]
pub async fn save_text_file_dialog(
    app: AppHandle,
    default_name: String,
    content: String,
) -> AppResult<Option<String>> {
    let mut builder = app.dialog().file();
    if !default_name.trim().is_empty() {
        builder = builder.set_file_name(&default_name);
        if let Some(ext) = std::path::Path::new(&default_name)
            .extension()
            .and_then(|value| value.to_str())
        {
            builder = builder.add_filter(ext.to_uppercase(), &[ext]);
        }
    }
    let Some(path) = builder.blocking_save_file() else {
        return Ok(None);
    };
    let path_string = path.to_string();
    let path_buf = PathBuf::from(&path_string);
    if let Some(parent) = path_buf.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&path_buf, content.as_bytes())?;
    Ok(Some(path_string))
}

#[tauri::command]
pub async fn prepare_model_dir_change(
    app: AppHandle,
    payload: PrepareModelDirChangeRequest,
) -> AppResult<model_dir_migration::PrepareModelDirChangePayload> {
    model_dir_migration::prepare_model_dir_change(&app, payload)
}

#[tauri::command]
pub async fn start_model_dir_migration(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: StartModelDirMigrationRequest,
) -> AppResult<Value> {
    model_dir_migration::start_model_dir_migration(app, state, payload)
}

#[tauri::command]
pub async fn respond_model_dir_migration_conflict(
    state: State<'_, AppState>,
    payload: RespondModelDirMigrationConflictRequest,
) -> AppResult<Value> {
    model_dir_migration::respond_model_dir_migration_conflict(state, payload)
}

#[tauri::command]
pub async fn confirm_model_dir_migration_switch(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: ConfirmModelDirMigrationSwitchRequest,
) -> AppResult<Value> {
    model_dir_migration::confirm_model_dir_migration_switch(app, state, payload)
}

#[tauri::command]
pub async fn cancel_model_dir_migration(
    state: State<'_, AppState>,
    payload: CancelModelDirMigrationRequest,
) -> AppResult<Value> {
    model_dir_migration::cancel_model_dir_migration(state, payload)
}

const AUDIO_EXTENSIONS: &[&str] = &["wav", "mp3", "flac", "m4a", "aac", "ogg", "opus"];
const VIDEO_EXTENSIONS: &[&str] = &["mp4", "mkv", "mov", "avi", "webm", "flv"];

#[derive(Debug, Serialize)]
pub struct ScanAudioPathsResult {
    pub files: Vec<String>,
    pub warnings: Vec<String>,
}

fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| AUDIO_EXTENSIONS.contains(&ext.to_lowercase().as_str()))
        .unwrap_or(false)
}

fn is_media_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            let ext = ext.to_lowercase();
            AUDIO_EXTENSIONS.contains(&ext.as_str()) || VIDEO_EXTENSIONS.contains(&ext.as_str())
        })
        .unwrap_or(false)
}

const MAX_SCAN_DIR_DEPTH: usize = 64;

/// Returns whether any previously visited directory was skipped in this subtree.
fn collect_matching_files<F>(
    dir: &Path,
    matcher: &F,
    on_file: &mut dyn FnMut(String),
    warnings: &mut Vec<String>,
    visited: &mut std::collections::HashSet<PathBuf>,
    depth: usize,
) -> bool
where
    F: Fn(&Path) -> bool,
{
    if depth >= MAX_SCAN_DIR_DEPTH {
        warnings.push(format!(
            "{}: maximum directory depth exceeded",
            dir.display()
        ));
        return false;
    }
    let visit_key = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    if !visited.insert(visit_key) {
        return true;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            warnings.push(format!("{}: {}", dir.display(), error));
            return false;
        }
    };
    let mut skipped_duplicate_dir = false;
    for entry in entries {
        match entry {
            Ok(entry) => {
                let path = entry.path();
                let is_dir = match entry.file_type() {
                    Ok(file_type) if file_type.is_symlink() => path.is_dir(),
                    Ok(file_type) => file_type.is_dir(),
                    Err(_) => path.is_dir(),
                };
                if is_dir {
                    skipped_duplicate_dir |= collect_matching_files(
                        &path,
                        matcher,
                        on_file,
                        warnings,
                        visited,
                        depth + 1,
                    );
                } else if matcher(&path) && path.is_file() {
                    on_file(path_to_string(&path));
                }
            }
            Err(error) => warnings.push(format!("{}: {}", dir.display(), error)),
        }
    }
    skipped_duplicate_dir
}

fn collect_audio_files(dir: &Path, results: &mut Vec<String>, warnings: &mut Vec<String>) {
    let mut visited = std::collections::HashSet::new();
    collect_matching_files(
        dir,
        &is_audio_file,
        &mut |file| results.push(file),
        warnings,
        &mut visited,
        0,
    );
}

fn collect_audio_files_shallow(dir: &Path, results: &mut Vec<String>, warnings: &mut Vec<String>) {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            warnings.push(format!("{}: {}", dir.display(), error));
            return;
        }
    };
    for entry in entries {
        match entry {
            Ok(entry) => {
                let path = entry.path();
                if is_audio_file(&path) && path.is_file() {
                    results.push(path.to_string_lossy().to_string());
                }
            }
            Err(error) => warnings.push(format!("{}: {}", dir.display(), error)),
        }
    }
}

fn stable_dedup(paths: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut deduped = Vec::with_capacity(paths.len());
    for path in paths {
        if seen.insert(path.clone()) {
            deduped.push(path);
        }
    }
    deduped
}

fn scan_audio_paths_sync(
    paths: Vec<String>,
    recursive: bool,
    sort_files: bool,
) -> ScanAudioPathsResult {
    let mut files = Vec::new();
    let mut warnings = Vec::new();
    let mut visited = std::collections::HashSet::new();
    for raw in paths {
        let target = Path::new(&raw);
        if target.is_file() {
            if is_audio_file(target) {
                files.push(target.to_string_lossy().to_string());
            } else {
                warnings.push(format!("unsupported file: {}", target.display()));
            }
        } else if target.is_dir() {
            if recursive {
                collect_matching_files(
                    target,
                    &is_audio_file,
                    &mut |file| files.push(file),
                    &mut warnings,
                    &mut visited,
                    0,
                );
            } else {
                collect_audio_files_shallow(target, &mut files, &mut warnings);
            }
        } else {
            warnings.push(format!("path not found: {}", raw));
        }
    }
    if sort_files {
        files.sort();
        files.dedup();
    } else {
        files = stable_dedup(files);
    }
    ScanAudioPathsResult { files, warnings }
}

#[derive(Debug, Serialize)]
pub struct ScanMediaPathsResult {
    files: Vec<String>,
    warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sources: Option<Vec<MediaScanSource>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaScanSource {
    path: String,
    kind: MediaSourceKind,
    file_indices: Vec<usize>,
    warning_indices: Vec<usize>,
    skipped_duplicate_dir: bool,
    skipped_duplicates: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
enum MediaSourceKind {
    File,
    Directory,
    Unknown,
}

fn scan_media_paths_sync(paths: Vec<String>, include_sources: bool) -> ScanMediaPathsResult {
    use std::collections::btree_map::Entry;

    // Keep the first owner of each exact path. Ordered iteration gives final file indices.
    let mut owners = std::collections::BTreeMap::new();
    let mut sources = include_sources.then(|| Vec::with_capacity(paths.len()));
    let mut warnings = Vec::new();
    let mut visited = std::collections::HashSet::new();
    for (index, raw) in paths.into_iter().enumerate() {
        let target = Path::new(&raw);
        let warning_start = warnings.len();
        let mut skipped_duplicate_dir = false;
        let mut skipped_duplicates = 0;
        let mut add_file = |path: String| match owners.entry(path) {
            Entry::Vacant(entry) => {
                entry.insert(index);
            }
            Entry::Occupied(_) => skipped_duplicates += 1,
        };
        let kind = match target.metadata() {
            Ok(metadata) if metadata.is_file() => {
                if is_media_file(target) {
                    add_file(raw.clone());
                } else {
                    warnings.push(format!("unsupported file: {raw}"));
                }
                MediaSourceKind::File
            }
            Ok(metadata) if metadata.is_dir() => {
                skipped_duplicate_dir = collect_matching_files(
                    target,
                    &is_media_file,
                    &mut add_file,
                    &mut warnings,
                    &mut visited,
                    0,
                );
                MediaSourceKind::Directory
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                warnings.push(format!("{raw}: {error}"));
                MediaSourceKind::Unknown
            }
            _ => {
                warnings.push(format!("path not found: {raw}"));
                MediaSourceKind::Unknown
            }
        };
        if let Some(sources) = &mut sources {
            sources.push(MediaScanSource {
                path: raw,
                kind,
                file_indices: Vec::new(),
                warning_indices: (warning_start..warnings.len()).collect(),
                skipped_duplicate_dir,
                skipped_duplicates,
            });
        }
    }
    let mut files = Vec::with_capacity(owners.len());
    for (path, owner) in owners {
        if let Some(sources) = &mut sources {
            sources[owner].file_indices.push(files.len());
        }
        files.push(path);
    }
    ScanMediaPathsResult {
        files,
        warnings,
        sources,
    }
}

#[tauri::command]
pub async fn scan_audio_paths(paths: Vec<String>) -> AppResult<ScanAudioPathsResult> {
    tauri::async_runtime::spawn_blocking(move || scan_audio_paths_sync(paths, true, true))
        .await
        .map_err(|error| AppError::Worker(format!("Failed to scan audio paths: {error}")))
}

#[tauri::command]
pub async fn scan_audio_paths_with_options(
    paths: Vec<String>,
    recursive: Option<bool>,
    sort_files: Option<bool>,
) -> AppResult<ScanAudioPathsResult> {
    let recursive = recursive.unwrap_or(true);
    let sort_files = sort_files.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || scan_audio_paths_sync(paths, recursive, sort_files))
        .await
        .map_err(|error| AppError::Worker(format!("Failed to scan audio paths: {error}")))
}

#[tauri::command]
pub async fn scan_media_paths(
    paths: Vec<String>,
    include_sources: Option<bool>,
) -> AppResult<ScanMediaPathsResult> {
    tauri::async_runtime::spawn_blocking(move || {
        scan_media_paths_sync(paths, include_sources.unwrap_or(false))
    })
    .await
    .map_err(|error| AppError::Worker(format!("Failed to scan media paths: {error}")))
}

// Only spellings that collided in the input list reach this command. Compare
// the exact names returned by the filesystem, including on case-sensitive shares.
#[tauri::command]
pub async fn media_path_representatives(paths: Vec<String>) -> AppResult<Vec<usize>> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut first = std::collections::HashMap::new();
        paths
            .iter()
            .enumerate()
            .map(|(index, path)| match std::fs::canonicalize(path) {
                Ok(resolved) => *first.entry(resolved).or_insert(index),
                // An offline or unreadable path cannot establish an alias.
                Err(_) => index,
            })
            .collect()
    })
    .await
    .map_err(|error| AppError::Worker(format!("Failed to compare media paths: {error}")))
}

#[tauri::command]
pub async fn list_audio_files(path: String) -> AppResult<Vec<String>> {
    Ok(scan_audio_paths(vec![path]).await?.files)
}

fn resolve_reveal_path(app: &AppHandle, path: &str) -> AppResult<PathBuf> {
    let target = PathBuf::from(path);
    if target.is_absolute() {
        return Ok(target);
    }

    // Worker output paths may be entered as a relative directory. Keep this
    // resolution identical to the worker's PYMSS_STUDIO_DEFAULT_OUTPUT_DIR
    // handling so Explorer opens the directory where inference wrote files.
    let output_root = storage::outputs_dir(app)?;
    Ok(output_root
        .parent()
        .unwrap_or(output_root.as_path())
        .join(target))
}

fn runtime_core_log_path(runtime_envs: &Path, path: &Path) -> AppResult<PathBuf> {
    let overlays = runtime_envs.canonicalize()?.join(".overlays");
    let log = path.canonicalize()?;
    if log.parent().and_then(Path::parent) != Some(overlays.as_path())
        || !matches!(log.file_name().and_then(|name| name.to_str()),
            Some("pymss-core-plan.log" | "pymss-core-update.log"))
        || !log.is_file()
    {
        return Err(AppError::Worker("Invalid runtime core log path".into()));
    }
    Ok(log)
}

#[cfg(any(target_os = "windows", test))]
fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

#[tauri::command]
pub async fn open_runtime_core_log(app: AppHandle, path: String) -> AppResult<()> {
    let log = runtime_core_log_path(&storage::runtime_envs_dir(&app)?, Path::new(&path))?;
    #[cfg(target_os = "windows")]
    Command::new("notepad.exe")
        .arg(strip_windows_verbatim_prefix(&log))
        .spawn()?;
    #[cfg(target_os = "macos")]
    Command::new("open").arg("-t").arg(log).spawn()?;
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut command = Command::new("xdg-open");
        #[cfg(target_os = "linux")]
        crate::appimage_environment::clean_environment(
            &mut command,
            std::env::var_os("APPDIR").as_deref(),
        );
        command.arg(log).spawn()?;
    }
    Ok(())
}

#[tauri::command]
pub async fn reveal_path(app: AppHandle, path: String) -> AppResult<()> {
    let resolved = resolve_reveal_path(&app, &path)?;
    let target = resolved.as_path();
    let reveal_target = reveal_target_path(target);
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer").arg(reveal_target).spawn()?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(reveal_target).spawn()?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut command = Command::new("xdg-open");
        #[cfg(target_os = "linux")]
        crate::appimage_environment::clean_environment(
            &mut command,
            std::env::var_os("APPDIR").as_deref(),
        );
        command.arg(reveal_target).spawn()?;
    }
    Ok(())
}

#[tauri::command]
pub async fn begin_editor_recording(
    app: AppHandle,
    project_id: String,
) -> AppResult<EditorRecordingHandle> {
    let recordings_dir = editor_recordings_dir(&app, &project_id)?;
    std::fs::create_dir_all(&recordings_dir)?;
    let base = now_millis();
    for suffix in 0..1000u16 {
        let recording_id = if suffix == 0 {
            format!("recording_{base}")
        } else {
            format!("recording_{base}_{suffix}")
        };
        let partial_path = recordings_dir.join(format!("{recording_id}.pcm.partial"));
        match OpenOptions::new().write(true).create_new(true).open(partial_path) {
            Ok(_) => return Ok(EditorRecordingHandle { recording_id }),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    Err(AppError::Worker("could not allocate a recording file".into()))
}

#[tauri::command]
pub async fn append_editor_recording_chunk(
    app: AppHandle,
    project_id: String,
    recording_id: String,
    data_base64: String,
) -> AppResult<()> {
    let recording_id = validate_recording_id(&recording_id)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64)
        .map_err(|error| AppError::Worker(format!("invalid recording chunk: {error}")))?;
    if bytes.is_empty() || bytes.len() > 2 * 1024 * 1024 || bytes.len() % 2 != 0 {
        return Err(AppError::Worker("invalid recording chunk size".into()));
    }
    let partial_path = editor_recordings_dir(&app, &project_id)?
        .join(format!("{recording_id}.pcm.partial"));
    let mut file = OpenOptions::new().append(true).open(partial_path)?;
    file.write_all(&bytes)?;
    Ok(())
}

#[tauri::command]
pub async fn finish_editor_recording(
    app: AppHandle,
    project_id: String,
    recording_id: String,
    sample_rate: u32,
    channels: u16,
) -> AppResult<EditorRecordingResult> {
    let recording_id = validate_recording_id(&recording_id)?;
    let recordings_dir = editor_recordings_dir(&app, &project_id)?;
    finalize_recording(&recordings_dir, recording_id, sample_rate, channels)
}

fn finalize_recording(
    recordings_dir: &Path,
    recording_id: &str,
    sample_rate: u32,
    channels: u16,
) -> AppResult<EditorRecordingResult> {
    let partial_path = recordings_dir.join(format!("{recording_id}.pcm.partial"));
    let data_len_u64 = std::fs::metadata(&partial_path)?.len();
    if data_len_u64 == 0 || data_len_u64 % 2 != 0 || data_len_u64 > u32::MAX as u64 - 36 {
        return Err(AppError::Worker("recording does not contain valid PCM audio".into()));
    }
    let data_len = data_len_u64 as u32;
    let output_path = recordings_dir.join(format!("{recording_id}.wav"));
    let output_partial_path = recordings_dir.join(format!("{recording_id}.wav.partial"));
    if output_path.is_file() {
        return Err(AppError::Worker("The recording WAV has already been published".into()));
    }
    let mut input = std::fs::File::open(&partial_path)?;
    let create_wave = || OpenOptions::new().write(true).create_new(true).open(&output_partial_path);
    let mut output = match create_wave() {
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            // A failed publication may have left this take's temporary WAV locked.
            // Rebuild it from the retained PCM only after the file can be removed.
            std::fs::remove_file(&output_partial_path)?;
            create_wave()?
        }
        result => result?,
    };
    let write_result = (|| -> AppResult<()> {
        output.write_all(&pcm_wav_header(data_len, sample_rate, channels)?)?;
        std::io::copy(&mut input, &mut output)?;
        output.flush()?;
        output.sync_all()?;
        Ok(())
    })();
    drop(input);
    drop(output);
    let published = write_result.and_then(|_| {
        std::fs::rename(&output_partial_path, &output_path)?;
        Ok(())
    });
    if let Err(error) = published {
        let _ = std::fs::remove_file(&output_partial_path);
        return Err(error);
    }
    // The WAV is already usable. A busy PCM file must not cause a second publication.
    if let Err(error) = std::fs::remove_file(partial_path) {
        crate::session_log::early("WARN", "editor.recording", &format!("Could not remove temporary PCM: {error}"));
    }

    let duration = data_len as f64 / (sample_rate as f64 * channels as f64 * 2.0);
    Ok(EditorRecordingResult {
        path: output_path.to_string_lossy().to_string(),
        name: format!("{recording_id}.wav"),
        duration,
        sample_rate,
        channels,
    })
}

#[tauri::command]
pub async fn cancel_editor_recording(
    app: AppHandle,
    project_id: String,
    recording_id: String,
) -> AppResult<()> {
    let recording_id = validate_recording_id(&recording_id)?;
    let partial_path = editor_recordings_dir(&app, &project_id)?
        .join(format!("{recording_id}.pcm.partial"));
    let wav_partial_path = editor_recordings_dir(&app, &project_id)?
        .join(format!("{recording_id}.wav.partial"));
    let mut first_error = None;
    for path in [partial_path, wav_partial_path] {
        if let Err(error) = std::fs::remove_file(path) {
            if error.kind() != std::io::ErrorKind::NotFound && first_error.is_none() {
                first_error = Some(error);
            }
        }
    }
    match first_error {
        Some(error) => Err(error.into()),
        None => Ok(()),
    }
}

#[tauri::command]
pub async fn discard_editor_recording(
    app: AppHandle,
    project_id: String,
    recording_id: String,
) -> AppResult<()> {
    let recording_id = validate_recording_id(&recording_id)?;
    let directory = editor_recordings_dir(&app, &project_id)?;
    remove_recording_files(&directory, recording_id)
}

fn remove_recording_files(directory: &Path, recording_id: &str) -> AppResult<()> {
    let mut first_error = None;
    for suffix in [".wav", ".pcm.partial", ".wav.partial"] {
        let path = directory.join(format!("{recording_id}{suffix}"));
        if let Err(error) = std::fs::remove_file(path) {
            if error.kind() != std::io::ErrorKind::NotFound && first_error.is_none() {
                first_error = Some(error);
            }
        }
    }
    match first_error {
        Some(error) => Err(error.into()),
        None => Ok(()),
    }
}

fn reveal_target_path(path: &Path) -> &Path {
    if path.is_file() {
        return path.parent().unwrap_or(path);
    }
    if path.is_dir() {
        return path;
    }
    path.ancestors()
        .skip(1)
        .find(|ancestor| ancestor.is_dir())
        .unwrap_or_else(|| path.parent().unwrap_or(path))
}

#[derive(Serialize)]
pub struct TrashResult {
    pub trashed: Vec<String>,
    pub failed: Vec<String>,
}

#[tauri::command]
pub async fn start_runtime_core_update(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: Value,
) -> AppResult<Value> {
    let task_id = payload
        .get("taskId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("runtime_core_update_{}", chrono_like_timestamp()));
    let mut payload = payload;
    if let Some(object) = payload.as_object_mut() {
        object.insert("taskId".to_string(), Value::String(task_id.clone()));
    }
    spawn_worker_background(app, state, "update_runtime_core", task_id.clone(), payload)?;
    Ok(serde_json::json!({ "taskId": task_id, "started": true }))
}

fn is_ignored_empty_dir_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name == ".DS_Store")
}

fn is_link_metadata(metadata: &std::fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

fn is_effectively_empty_dir(path: &Path) -> std::io::Result<bool> {
    let metadata = std::fs::symlink_metadata(path)?;
    if !metadata.is_dir() || is_link_metadata(&metadata) {
        return Ok(false);
    }
    for entry in std::fs::read_dir(path)? {
        let child = entry?.path();
        let metadata = std::fs::symlink_metadata(&child)?;
        if is_link_metadata(&metadata) {
            return Ok(false);
        }
        if metadata.is_dir() {
            if !is_effectively_empty_dir(&child)? {
                return Ok(false);
            }
        } else if !metadata.is_file() || !is_ignored_empty_dir_file(&child) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn normalize_trash_empty_dirs(paths: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut dirs: Vec<String> = paths
        .into_iter()
        .filter(|path| !path.trim().is_empty())
        .filter(|path| seen.insert(normalize_path_key(path)))
        .collect();
    dirs.sort_by_key(|path| {
        std::cmp::Reverse(Path::new(path).components().count())
    });
    dirs
}

#[tauri::command]
pub async fn move_paths_to_trash(paths: Vec<String>, empty_dirs: Option<Vec<String>>) -> AppResult<TrashResult> {
    Ok(trash_targets(paths, empty_dirs.unwrap_or_default(), |path| path.metadata()))
}

fn trash_targets(
    paths: Vec<String>,
    empty_dirs: Vec<String>,
    inspect: impl Fn(&Path) -> std::io::Result<std::fs::Metadata>,
) -> TrashResult {
    let mut trashed = Vec::new();
    let mut failed = Vec::new();
    let files = paths.into_iter().map(|path| (path, false));
    let folders = normalize_trash_empty_dirs(empty_dirs).into_iter().map(|path| (path, true));
    for (path, folder) in files.chain(folders) {
        let target = Path::new(&path);
        if !target.is_absolute() || (folder && target.parent().is_none()) {
            failed.push(path);
            continue;
        }
        // Only a confirmed absence is equivalent to successful cleanup.
        let metadata = match inspect(target) {
            Ok(metadata) => metadata,
            Err(error) => {
                if error.kind() == std::io::ErrorKind::NotFound {
                    trashed.push(path);
                } else {
                    failed.push(path);
                }
                continue;
            }
        };
        if folder {
            match is_effectively_empty_dir(target) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(_) => {
                    failed.push(path);
                    continue;
                }
            }
        } else if !metadata.is_file() {
            failed.push(path);
            continue;
        }
        match trash::delete(target) {
            Ok(()) => trashed.push(path),
            Err(_) => failed.push(path),
        }
    }
    TrashResult { trashed, failed }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn config_sync_reuses_staging_only_after_runtime_contention() {
        let state = AppState::new();
        let busy = with_config_staging(&state, |dir| {
            fs::write(dir.join("model.yaml"), b"config")?;
            Err(AppError::Worker("RUNTIME_BUSY: inference".into()))
        });
        assert!(busy.is_err());
        let mut path = PathBuf::new();
        with_config_staging(&state, |dir| {
            path = dir.to_owned();
            assert_eq!(fs::read(dir.join("model.yaml"))?, b"config");
            assert!(with_config_staging(&state, |_| panic!("overlapping sync")).is_err());
            Ok(Value::Null)
        })
        .unwrap();
        assert!(!path.exists());
        let error = with_config_staging(&state, |dir| {
            path = dir.to_owned();
            Err(AppError::Worker("invalid configuration".into()))
        });
        assert!(error.is_err());
        assert!(!path.exists());
    }

    #[test]
    fn cancel_shared_worker_unregisters_completed_items_without_cancelling_them() {
        use std::process::{Command, Stdio};
        use std::sync::{Arc, Mutex};

        let state = AppState::new();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        child.wait().unwrap();
        let worker = Arc::new(Mutex::new(child));
        for id in ["done", "running", "queued"] {
            state.tasks.lock().unwrap().insert(id.into(), worker.clone());
        }
        state.terminal_tasks.lock().unwrap().insert("done".into());

        assert!(take_task_cancellation(&state, "done").is_none());
        assert_eq!(state.tasks.lock().unwrap().len(), 3);
        let (removed, mut ids) = take_task_cancellation(&state, "running").unwrap();
        assert!(Arc::ptr_eq(&removed, &worker));
        ids.sort();
        assert_eq!(ids, ["queued", "running"]);
        assert!(state.tasks.lock().unwrap().is_empty());
        assert_eq!(*state.cancelled_tasks.lock().unwrap(), ids.into_iter().collect());
    }

    #[test]
    fn gpu_probe_request_preserves_options_and_rejects_unsafe_task_identifiers() {
        let (task_id, payload) = prepare_runtime_gpu_probe_payload(serde_json::json!({
            "taskId": "runtime-probe_1", "deviceIds": [0, 1], "modes": ["miopen", "nativeHip"], "includeFp16": false,
        })).unwrap();
        assert_eq!(task_id, "runtime-probe_1");
        assert_eq!(payload["deviceIds"], serde_json::json!([0, 1]));
        assert_eq!(payload["modes"], serde_json::json!(["miopen", "nativeHip"]));
        assert_eq!(payload["includeFp16"], false);
        assert!(prepare_runtime_gpu_probe_payload(serde_json::json!({})).unwrap().0.starts_with("runtime_gpu_probe_"));
        for payload in [serde_json::Value::Null, serde_json::json!([]), serde_json::json!({"taskId": 1})] {
            assert!(prepare_runtime_gpu_probe_payload(payload).is_err());
        }
        for task_id in ["", "../probe", "C:\\probe", "probe/name", "probe\nname", &"a".repeat(129)] {
            assert!(prepare_runtime_gpu_probe_payload(serde_json::json!({"taskId": task_id})).is_err(), "{task_id:?}");
        }
    }

    #[test]
    fn runtime_management_accepts_windows_and_linux_only() {
        for platform in ["windows", "linux"] {
            assert!(runtime_management_supported(platform), "{platform}");
        }
        for platform in ["macos", "android", "unknown", ""] {
            assert!(!runtime_management_supported(platform), "{platform}");
        }
    }

    fn temp_test_dir(name: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after unix epoch")
            .as_nanos();
        std::env::temp_dir().join(format!("pymss-studio-{name}-{unique}"))
    }

    #[test]
    fn editor_project_id_validation_preserves_normal_project_identity() {
        for project_id in [
            "edit_task_1720000000000_abc12",
            "edit_blank_1720000000000",
            "project-with.dots",
        ] {
            assert_eq!(validate_editor_project_id(project_id).unwrap(), project_id);
        }
        let longest_id = "a".repeat(96);
        assert_eq!(validate_editor_project_id(&longest_id).unwrap(), longest_id);
    }

    #[test]
    fn editor_project_id_validation_rejects_path_and_label_aliases() {
        for project_id in [
            "", " ", ".", "..", "../project", "project/name", "project\\name",
            "project:name", "project?name", "project.", "_project", "project_", "目录",
        ] {
            assert!(validate_editor_project_id(project_id).is_err(), "accepted {project_id}");
        }
        let long_a = format!("{}a", "x".repeat(96));
        let long_b = format!("{}b", "x".repeat(96));
        assert_eq!(safe_file_name(&long_a), safe_file_name(&long_b));
        assert!(validate_editor_project_id(&long_a).is_err());
        assert!(validate_editor_project_id(&long_b).is_err());
    }

    #[test]
    fn trash_reports_unreadable_targets_and_accepts_only_confirmed_absence() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("mix.wav");
        let folder = root.path().join("output");
        let missing = root.path().join("missing.wav");
        fs::write(&file, b"audio").unwrap();
        fs::create_dir(&folder).unwrap();
        let result = trash_targets(
            vec![path_to_string(&file), path_to_string(&missing)],
            vec![path_to_string(&folder)],
            |path| {
                if path == missing { path.metadata() }
                else { Err(std::io::ErrorKind::PermissionDenied.into()) }
            },
        );
        assert_eq!(result.trashed, vec![path_to_string(&missing)]);
        assert_eq!(result.failed, vec![path_to_string(&file), path_to_string(&folder)]);
        assert!(file.is_file() && folder.is_dir());
    }

    #[test]
    fn effectively_empty_dir_allows_ds_store_and_empty_children() {
        let root = temp_test_dir("empty-dir-ds-store");
        let child = root.join("album").join("track");
        fs::create_dir_all(&child).expect("create nested test dirs");
        fs::write(root.join(".DS_Store"), b"finder metadata").expect("write ds store");
        fs::write(child.join(".DS_Store"), b"finder metadata").expect("write nested ds store");

        assert!(is_effectively_empty_dir(&root).unwrap());

        fs::remove_dir_all(&root).expect("remove test dir");
    }

    #[test]
    fn effectively_empty_dir_rejects_user_files() {
        let root = temp_test_dir("empty-dir-user-file");
        fs::create_dir_all(&root).expect("create test dir");
        fs::write(root.join("vocals.wav"), b"audio").expect("write user file");

        assert!(!is_effectively_empty_dir(&root).unwrap());

        fs::remove_dir_all(&root).expect("remove test dir");
    }

    #[test]
    fn editor_export_temp_cleanup_only_removes_the_cancelled_task_files() {
        let root = temp_test_dir("editor-export-temp-cleanup");
        fs::create_dir_all(&root).expect("create export temp root");
        let cancelled = root.join(".pymss-export-task_one-abcd.wav.part");
        let mix_buffer = root.join(".pymss-export-task_one-abcd.mix.part");
        let cancel_token = root.join(".pymss-export-task_one.cancel");
        let other = root.join(".pymss-export-task_two-abcd.wav.part");
        let completed = root.join("mix.wav");
        fs::write(&cancelled, b"partial").expect("write cancelled export temp");
        fs::write(&mix_buffer, b"partial mix").expect("write cancelled mix temp");
        fs::write(&cancel_token, b"cancel").expect("write cancelled export token");
        fs::write(&other, b"partial").expect("write other export temp");
        fs::write(&completed, b"audio").expect("write completed export");

        cleanup_editor_export_temp_files(&root, "task:one");

        assert!(!cancelled.exists());
        assert!(!mix_buffer.exists());
        assert!(!cancel_token.exists());
        assert!(other.exists());
        assert!(completed.exists());
        fs::remove_dir_all(&root).expect("remove export temp root");
    }

    #[test]
    fn runtime_core_log_path_accepts_only_existing_core_logs_in_the_overlay() {
        let root = tempfile::tempdir().unwrap();
        let backend = root.path().join(".overlays/cuda");
        fs::create_dir_all(&backend).unwrap();
        for name in ["pymss-core-plan.log", "pymss-core-update.log"] {
            let file = backend.join(name);
            assert!(runtime_core_log_path(root.path(), &file).is_err());
            fs::write(&file, "log").unwrap();
            assert_eq!(runtime_core_log_path(root.path(), &file).unwrap(), file.canonicalize().unwrap());
        }
        for file in [backend.join("other.log"), root.path().join("pymss-core-plan.log")] {
            fs::write(&file, "log").unwrap();
            assert!(runtime_core_log_path(root.path(), &file).is_err());
        }
    }

    #[test]
    fn reveal_target_falls_back_to_existing_parent_for_missing_file() {
        let root = temp_test_dir("reveal-missing-file");
        let missing = root.join("runtime").join("install.log");
        fs::create_dir_all(missing.parent().unwrap()).expect("create reveal parent");

        assert_eq!(reveal_target_path(&missing), missing.parent().unwrap());

        fs::remove_dir_all(&root).expect("remove reveal test dir");
    }

    #[test]
    fn reveal_target_uses_the_file_parent_for_existing_file() {
        let root = temp_test_dir("reveal-existing-file");
        let file = root.join("install.log");
        fs::create_dir_all(&root).expect("create reveal root");
        fs::write(&file, b"log").expect("write reveal file");

        assert_eq!(reveal_target_path(&file), root.as_path());

        fs::remove_dir_all(&root).expect("remove reveal test dir");
    }

    #[test]
    fn pcm_wav_header_describes_mono_pcm16_audio() {
        let header = pcm_wav_header(96_000, 48_000, 1).expect("create wav header");

        assert_eq!(&header[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(header[4..8].try_into().unwrap()), 96_036);
        assert_eq!(&header[8..12], b"WAVE");
        assert_eq!(u16::from_le_bytes(header[20..22].try_into().unwrap()), 1);
        assert_eq!(u16::from_le_bytes(header[22..24].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(header[24..28].try_into().unwrap()), 48_000);
        assert_eq!(u32::from_le_bytes(header[28..32].try_into().unwrap()), 96_000);
        assert_eq!(u16::from_le_bytes(header[34..36].try_into().unwrap()), 16);
        assert_eq!(u32::from_le_bytes(header[40..44].try_into().unwrap()), 96_000);
    }

    #[test]
    fn relink_bulk_reserves_exact_paths_before_filename_fallbacks() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("A").join("take.wav");
        let b = root.path().join("B").join("take.wav");
        fs::create_dir_all(a.parent().unwrap()).unwrap();
        fs::write(&a, b"one").unwrap();
        let first = serde_json::json!({"id":"a","path":"old/A/take.wav","relativePath":"A/take.wav","missing":true});
        let second = serde_json::json!({"id":"b","path":"old/B/take.wav","relativePath":"B/take.wav","missing":true});
        for mut sources in [vec![first.clone(), second.clone()], vec![second.clone(), first.clone()]] {
            let result = relink_missing_sources(&mut sources, "a", a.to_str().unwrap(), true).unwrap();
            assert_eq!(result, (1, vec!["b".to_string()]));
            assert_eq!(sources.iter().find(|s| s["id"] == "b").unwrap(), &second);
            assert_eq!(sources.iter().find(|s| s["id"] == "a").unwrap()["path"], path_to_string(&a));
        }

        fs::create_dir_all(b.parent().unwrap()).unwrap();
        fs::write(&b, b"two").unwrap();
        let mut sources = vec![first, second];
        assert_eq!(relink_missing_sources(&mut sources, "a", a.to_str().unwrap(), true).unwrap().0, 2);
        assert_eq!(sources[0]["path"], path_to_string(&a));
        assert_eq!(sources[1]["path"], path_to_string(&b));
    }

    #[test]
    fn relink_bulk_distinguishes_a_root_file_from_a_missing_subfolder_file() {
        let temp = tempfile::tempdir().unwrap();
        for name in ["ordinary", "B"] {
            let root = temp.path().join(name);
            fs::create_dir(&root).unwrap();
            let path = root.join("take.wav");
            fs::write(&path, b"one").unwrap();
            let nested = serde_json::json!({"id":"nested","path":"old/B/take.wav","relativePath":"B/take.wav","missing":true});
            let direct = serde_json::json!({"id":"root","path":"old/take.wav","relativePath":"take.wav","missing":true});
            for mut sources in [vec![direct.clone(), nested.clone()], vec![nested.clone(), direct.clone()]] {
                let result = relink_missing_sources(&mut sources, "root", path.to_str().unwrap(), true).unwrap();
                assert_eq!(result, (1, vec!["nested".to_string()]));
                assert_eq!(sources.iter().find(|s| s["id"] == "nested").unwrap(), &nested);
                assert_eq!(sources.iter().find(|s| s["id"] == "root").unwrap()["path"], path_to_string(&path));
            }

            // The search directory's name cannot break a tie between two filename matches.
            fs::create_dir(root.join("C")).unwrap();
            fs::write(root.join("C").join("take.wav"), b"two").unwrap();
            let mut sources = vec![serde_json::json!({"id":"anchor","path":"old/anchor.wav","relativePath":"anchor.wav","missing":true}), nested.clone()];
            assert_eq!(relink_missing_sources(&mut sources, "anchor", path.to_str().unwrap(), true).unwrap().0, 0);
            assert_eq!(sources[1], nested);
        }
    }

    #[test]
    fn relink_bulk_uses_the_filesystems_case_rules_for_candidates_and_occupied_files() {
        let root = tempfile::tempdir().unwrap();
        let lower = root.path().join("écho.wav");
        let upper = root.path().join("Écho.wav");
        fs::write(&lower, b"one").unwrap();
        let alias = upper.is_file();
        if !alias {
            fs::write(&upper, b"two").unwrap();
        }
        let mut sources = vec![
            serde_json::json!({"id":"a","path":"old/A/Écho.wav","relativePath":"Écho.wav","missing":true}),
            serde_json::json!({"id":"b","path":"old/B/écho.wav","relativePath":"écho.wav","missing":true}),
        ];
        let path = lower.to_str().unwrap();
        let mut batch = sources.clone();
        let result = relink_missing_sources(&mut batch, "b", path, true).unwrap();
        if alias {
            assert_eq!(result, (0, vec!["a".to_owned(), "b".to_owned()]));
            assert_eq!(batch, sources);
        } else {
            assert_eq!(result.0, 2);
            assert_eq!(batch[0]["path"], path_to_string(&upper));
            assert_eq!(batch[1]["path"], path_to_string(&lower));
        }

        // An already linked asset owns the file even if the stored spelling differs.
        sources[0]["path"] = serde_json::json!(upper);
        sources[0]["missing"] = serde_json::json!(false);
        let result = relink_missing_sources(&mut sources, "b", path, true).unwrap();
        assert_eq!(result.0, usize::from(!alias));
        assert_eq!(sources[1]["missing"], alias);
    }

    #[test]
    fn relink_bulk_leaves_contested_files_offline_but_allows_an_explicit_choice() {
        let root = tempfile::tempdir().unwrap();
        let picked = root.path().join("take.wav");
        fs::write(&picked, b"one").unwrap();
        let mut sources = vec![
            serde_json::json!({"id":"a","path":"old/A/take.wav","relativePath":"take.wav","missing":true}),
            serde_json::json!({"id":"b","path":"old/B/take.wav","relativePath":"take.wav","missing":true}),
        ];
        let old = sources.clone();
        let path = picked.to_str().unwrap();
        let result = relink_missing_sources(&mut sources, "a", path, true).unwrap();
        assert_eq!(result, (0, vec!["a".to_string(), "b".to_string()]));
        assert_eq!(sources, old);
        assert_eq!(relink_missing_sources(&mut sources, "a", path, false).unwrap().0, 1);
        assert_eq!(relink_missing_sources(&mut sources, "b", path, true).unwrap().0, 0);
        assert_eq!(sources[1], old[1]);
        assert_eq!(relink_missing_sources(&mut sources, "b", path, false).unwrap().0, 1);
        assert_eq!(sources[0]["path"], sources[1]["path"]);

        let mut shared = old;
        shared[1]["path"] = shared[0]["path"].clone();
        assert_eq!(relink_missing_sources(&mut shared, "a", path, true).unwrap().0, 2);
    }

    #[test]
    fn relink_manual_selection_does_not_claim_the_same_file_for_a_second_asset() {
        let root = tempfile::tempdir().unwrap();
        let picked = root.path().join("take.wav");
        fs::write(&picked, b"renamed voice").unwrap();
        let mut sources = vec![
            serde_json::json!({"id":"voice", "path":"voice.wav", "relativePath":"voice.wav", "missing":true}),
            serde_json::json!({"id":"backing", "path":"take.wav", "relativePath":"take.wav", "missing":true}),
        ];
        let backing = sources[1].clone();
        let (count, _) = relink_missing_sources(&mut sources, "voice", picked.to_str().unwrap(), false).unwrap();
        assert_eq!(count, 1);
        assert_eq!(sources[0]["path"], path_to_string(&picked));
        assert_eq!(sources[1], backing);
    }

    #[test]
    fn relink_uses_the_selected_audio_only_for_the_requested_missing_source() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let picked = root.join("take.wav");
        fs::write(&picked, b"take").unwrap();
        fs::write(root.join("other.wav"), b"other").unwrap();
        for folder in ["a", "b"] {
            fs::create_dir(root.join(folder)).unwrap();
            fs::write(root.join(folder).join("same.wav"), b"audio").unwrap();
        }
        let original = vec![
            serde_json::json!({"id":"anchor", "path":"voice.wav", "relativePath":"voice.wav",
                "missing":true, "peaksPath":"old.json", "peaks":[1]}),
            serde_json::json!({"id":"other", "path":"other.wav", "missing":true}),
            serde_json::json!({"id":"healthy", "path":"existing.wav", "missing":false}),
            serde_json::json!({"id":"ambiguous", "path":"same.wav", "missing":true}),
        ];
        for old_name_exists in [false, true] {
            if old_name_exists {
                fs::write(root.join("voice.wav"), b"different").unwrap();
            }
            let mut sources = original.clone();
            let result = relink_missing_sources(&mut sources, "anchor", picked.to_str().unwrap(), false).unwrap();
            assert_eq!(result, (1, Vec::new()));
            assert_eq!(sources[0]["path"], path_to_string(&picked));
            assert_eq!(sources[0]["relativePath"], "take.wav");
            assert!(sources[0]["peaksPath"].is_null());
            assert_eq!(sources[0]["peaks"], serde_json::json!([]));
            assert_eq!(&sources[1..], &original[1..]);
        }
        let mut bulk = original;
        let result = relink_missing_sources(&mut bulk, "anchor", picked.to_str().unwrap(), true).unwrap();
        assert_eq!(result, (2, vec!["ambiguous".into()]));
        assert_eq!(bulk[0]["path"], path_to_string(&root.join("voice.wav")));
        assert_eq!(bulk[1]["path"], path_to_string(&root.join("other.wav")));
        assert_eq!(bulk[2]["path"], "existing.wav");
    }

    #[test]
    fn relink_allows_manual_replacement_of_an_existing_unreadable_file_only() {
        let folder = tempfile::tempdir().unwrap();
        let original = folder.path().join("broken.wav");
        let replacement = folder.path().join("replacement.wav");
        fs::write(&original, b"invalid").unwrap();
        fs::write(&replacement, b"replacement").unwrap();
        let mut project = serde_json::json!({ "sources": [
            {"id": "chosen", "path": original, "missing": true},
            {"id": "healthy", "path": replacement, "missing": false}
        ] });
        enrich_editor_project_sources(&mut project);
        let sources = project["sources"].as_array_mut().unwrap();
        let other = sources[1].clone();
        let picked = replacement.to_str().unwrap();
        assert_eq!(sources[0]["missing"], false);
        assert_eq!(relink_missing_sources(sources, "chosen", picked, true).unwrap().0, 0);
        assert_eq!(relink_missing_sources(sources, "chosen", picked, false).unwrap().0, 1);
        assert_eq!(sources[0]["path"], path_to_string(&replacement));
        assert_eq!(sources[1], other);
    }

    #[test]
    fn recording_publication_can_retry_after_a_failed_rename() {
        let directory = tempfile::tempdir().unwrap();
        let pcm = directory.path().join("recording_1.pcm.partial");
        let wav = directory.path().join("recording_1.wav");
        let samples = [1u8, 0, 2, 0];
        fs::write(&pcm, samples).unwrap();
        fs::create_dir(&wav).unwrap();
        assert!(finalize_recording(directory.path(), "recording_1", 48_000, 1).is_err());
        assert_eq!(fs::read(&pcm).unwrap(), samples);
        assert!(!directory.path().join("recording_1.wav.partial").exists());
        fs::remove_dir(&wav).unwrap();
        let result = finalize_recording(directory.path(), "recording_1", 48_000, 1).unwrap();
        assert_eq!(result.name, "recording_1.wav");
        assert_eq!(&fs::read(wav).unwrap()[44..], &samples);
        assert!(!pcm.exists());
    }

    #[test]
    fn recording_retry_replaces_only_its_unpublished_wave() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let pcm = root.join("recording_1.pcm.partial");
        let partial = root.join("recording_1.wav.partial");
        let other = root.join("recording_2.wav.partial");
        let samples = [1_u8, 0, 2, 0];
        fs::write(&pcm, samples).unwrap();
        fs::write(&partial, b"unfinished").unwrap();
        fs::write(&other, b"other take").unwrap();

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let locked = OpenOptions::new().read(true).share_mode(0).open(&partial).unwrap();
            assert!(finalize_recording(root, "recording_1", 48_000, 1).is_err());
            assert_eq!(fs::read(&pcm).unwrap(), samples);
            drop(locked);
        }
        finalize_recording(root, "recording_1", 48_000, 1).unwrap();
        assert_eq!(&fs::read(root.join("recording_1.wav")).unwrap()[44..], &samples);
        assert_eq!(fs::read(other).unwrap(), b"other take");
        assert!(!partial.exists() && !pcm.exists());
    }

    #[test]
    fn recording_retry_preserves_an_already_published_wave() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path();
        let pcm = root.join("recording_1.pcm.partial");
        let published = root.join("recording_1.wav");
        let samples = [1_u8, 0, 2, 0];
        fs::write(&pcm, samples).unwrap();
        fs::write(&published, b"published").unwrap();
        assert!(finalize_recording(root, "recording_1", 48_000, 1).is_err());
        assert_eq!(fs::read(&pcm).unwrap(), samples);
        assert_eq!(fs::read(published).unwrap(), b"published");
    }

    #[test]
    fn recording_id_validation_rejects_path_components() {
        assert!(validate_recording_id("recording_1720000000000").is_ok());
        assert!(validate_recording_id("../recording_1720000000000").is_err());
        assert!(validate_recording_id("recording_foo/bar").is_err());
        assert!(validate_recording_id("other_1720000000000").is_err());
    }

    #[test]
    fn debug_runtime_override_validates_the_interpreter_and_backend() {
        let root = temp_test_dir("runtime-debug-override");
        let python = root.join("cuda").join("bin").join("python");
        fs::create_dir_all(python.parent().unwrap()).expect("create runtime environment");
        fs::write(&python, b"stub").expect("write runtime interpreter");

        let (backend, resolved) = validate_debug_runtime_override(" CUDA ", &python.to_string_lossy())
            .expect("validate runtime override");
        assert_eq!(backend, "cuda");
        assert_eq!(PathBuf::from(resolved), python.canonicalize().unwrap());
        assert!(validate_debug_runtime_override("cpu", &python.to_string_lossy()).is_err());
        assert!(validate_debug_runtime_override("cuda", "missing/python").is_err());

        fs::remove_dir_all(&root).expect("remove runtime override test root");
    }

    #[test]
    fn editor_project_ids_for_tasks_are_safe_and_deduplicated() {
        let task_ids = vec![
            " task/one ".to_string(),
            "task/one".to_string(),
            "".to_string(),
            "task-two".to_string(),
        ];

        assert_eq!(
            editor_project_ids_for_task_ids(&task_ids),
            vec!["edit_task_one".to_string(), "edit_task-two".to_string()]
        );
    }

    #[test]
    fn editor_project_cleanup_removes_existing_dirs_and_reports_missing_ones() {
        let root = temp_test_dir("editor-project-cleanup");
        let existing_id = "edit_existing".to_string();
        let missing_id = "edit_missing".to_string();
        let recordings = root.join(&existing_id).join("recordings");
        fs::create_dir_all(&recordings).expect("create editor project directory");
        fs::write(recordings.join("take.wav"), b"audio").expect("write editor recording");
        fs::write(
            root.join(&existing_id).join("project.json"),
            r#"{"id":"edit_existing","sourceTaskId":"existing"}"#,
        ).expect("write editor project ownership");

        let result = remove_editor_project_dirs(
            &root,
            &[existing_id.clone(), missing_id.clone()],
            &["existing".to_string()],
        );

        assert_eq!(result.deleted_project_ids, vec![existing_id.clone()]);
        assert_eq!(result.missing_project_ids, vec![missing_id]);
        assert!(result.blocked_project_ids.is_empty());
        assert!(result.failed_project_ids.is_empty());
        assert!(!root.join(existing_id).exists());
        fs::remove_dir_all(&root).expect("remove editor cleanup test root");
    }

    #[cfg(windows)]
    #[test]
    fn editor_project_cleanup_can_retry_after_a_recording_is_unlocked() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("edit_existing");
        let manifest = project.join("project.json");
        let recordings = project.join("recordings");
        fs::create_dir_all(&recordings).unwrap();
        let contents = r#"{"id":"edit_existing","sourceTaskId":"existing"}"#;
        fs::write(&manifest, contents).unwrap();
        let audio = recordings.join("take.wav");
        fs::write(&audio, b"audio").unwrap();
        let locked = OpenOptions::new().read(true).share_mode(0).open(&audio).unwrap();
        let cleanup = || remove_editor_project_dirs(root.path(), &["edit_existing".into()], &["existing".into()]);

        assert_eq!(cleanup().failed_project_ids, ["edit_existing"]);
        assert_eq!(fs::read_to_string(&manifest).unwrap(), contents);
        assert_eq!(orphaned_editor_projects(root.path(), &[]).unwrap()[0].project_id, "edit_existing");
        drop(locked);
        assert_eq!(cleanup().deleted_project_ids, ["edit_existing"]);
        assert!(!project.exists());
    }

    #[cfg(windows)]
    #[test]
    fn editor_project_cleanup_keeps_a_standalone_project_visible_while_locked() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("edit_blank_1");
        let recordings = project.join("recordings");
        fs::create_dir_all(&recordings).unwrap();
        let manifest = project.join("project.json");
        fs::write(&manifest, r#"{"id":"edit_blank_1"}"#).unwrap();
        let audio = recordings.join("take.wav");
        fs::write(&audio, b"audio").unwrap();
        let locked = OpenOptions::new().read(true).share_mode(0).open(&audio).unwrap();
        assert!(delete_single_editor_project(&project).is_err());
        assert!(manifest.is_file());
        drop(locked);
        assert!(delete_single_editor_project(&project).unwrap());
        assert!(!delete_single_editor_project(&project).unwrap());
    }

    #[test]
    fn orphaned_editor_projects_cleanup_is_limited_to_confirmed_owners() {
        let root = tempfile::tempdir().unwrap();
        let project = |id: &str| root.path().join(format!("edit_{id}"));
        for (id, owner) in [("a", "a"), ("b", "b"), ("changed", "a"), ("live", "live")] {
            fs::create_dir_all(project(id)).unwrap();
            fs::write(project(id).join("project.json"), serde_json::json!({
                "id": format!("edit_{id}"), "sourceTaskId": owner
            }).to_string()).unwrap();
        }
        // B was not listed. The third project now belongs to another confirmed task.
        let confirmed = std::collections::HashMap::from([
            ("edit_a".to_string(), "a".to_string()),
            ("edit_changed".to_string(), "previous".to_string()),
            ("edit_live".to_string(), "live".to_string()),
        ]);
        let active = ["live".to_string()];
        let blocked = remove_confirmed_orphaned_projects(root.path(), &confirmed, &active, |ids| {
            assert!(ids.contains(&"edit_a".to_string()));
            assert!(!ids.contains(&"edit_live".to_string()));
            vec!["edit_a".to_string()]
        });
        assert_eq!(blocked.blocked_project_ids, ["edit_a"]);
        assert!(project("a").exists());

        let result = remove_confirmed_orphaned_projects(root.path(), &confirmed, &active, |_| Vec::new());
        assert_eq!(result.deleted_project_ids, ["edit_a"]);
        assert_eq!(result.failed_project_ids, ["edit_changed"]);
        assert!(!project("a").exists());
        for id in ["b", "changed", "live"] {
            assert!(project(id).join("project.json").is_file());
        }
    }

    #[test]
    fn orphaned_editor_projects_only_returns_unlinked_task_projects() {
        let root = temp_test_dir("orphaned-editor-projects");
        let active_dir = root.join("edit_active");
        let orphan_dir = root.join("edit_orphan");
        let blank_dir = root.join("edit_blank_1");
        fs::create_dir_all(&active_dir).expect("create active editor project");
        fs::create_dir_all(&orphan_dir).expect("create orphaned editor project");
        fs::create_dir_all(&blank_dir).expect("create blank editor project");
        fs::write(
            active_dir.join("project.json"),
            r#"{"id":"edit_active","name":"Active","sourceTaskId":"task-active"}"#,
        )
        .expect("write active editor project");
        fs::write(
            orphan_dir.join("project.json"),
            r#"{"id":"edit_orphan","name":"Orphan","sourceTaskId":"task-orphan"}"#,
        )
        .expect("write orphaned editor project");
        fs::write(
            blank_dir.join("project.json"),
            r#"{"id":"edit_blank_1","name":"Blank"}"#,
        )
        .expect("write blank editor project");

        let projects = orphaned_editor_projects(&root, &["task-active".to_string()])
            .expect("list orphaned editor projects");

        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].project_id, "edit_orphan");
        assert_eq!(projects[0].source_task_id, "task-orphan");
        fs::remove_dir_all(&root).expect("remove orphaned project test root");
    }

    #[test]
    fn editor_project_cleanup_rejects_lossy_task_id_collisions_and_unknown_ownership() {
        let root = temp_test_dir("editor-project-ownership");
        let project_id = editor_project_id_for_task_id("a:b");
        assert_eq!(project_id, editor_project_id_for_task_id("a/b"));
        let project_dir = root.join(&project_id);
        fs::create_dir_all(&project_dir).expect("create project directory");
        let project_path = project_dir.join("project.json");
        fs::write(&project_path, r#"{"id":"edit_a_b","sourceTaskId":"a:b"}"#).unwrap();
        let result = remove_editor_project_dirs(&root, &[project_id.clone()], &["a/b".to_string()]);
        assert_eq!(result.failed_project_ids, vec![project_id.clone()]);
        assert!(project_dir.is_dir());
        for content in [r#"{"id":"edit_a_b"}"#, r#"{"id":"other","sourceTaskId":"a:b"}"#, "invalid"] {
            fs::write(&project_path, content).unwrap();
            let result = remove_editor_project_dirs(&root, &[project_id.clone()], &["a:b".to_string()]);
            assert_eq!(result.failed_project_ids, vec![project_id.clone()]);
            assert!(project_dir.is_dir());
        }
        fs::write(&project_path, r#"{"id":"edit_a_b","sourceTaskId":"a:b"}"#).unwrap();
        let result = remove_editor_project_dirs(&root, &[project_id.clone()], &[" a:b ".to_string()]);
        assert_eq!(result.deleted_project_ids, vec![project_id]);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn native_path_keys_preserve_posix_case_and_literal_backslashes() {
        if cfg!(windows) {
            assert_eq!(normalize_path_key("C:\\Audio\\Song.wav"), normalize_path_key("c:/audio/song.wav"));
        } else {
            assert_ne!(normalize_path_key("/audio/Foo.wav"), normalize_path_key("/audio/foo.wav"));
            assert_ne!(normalize_path_key("/audio/a\\b.wav"), normalize_path_key("/audio/a/b.wav"));
            assert_eq!(normalize_trash_empty_dirs(vec!["/audio/Foo".into(), "/audio/foo".into()]).len(), 2);
        }
    }

    #[test]
    fn empty_directory_checks_do_not_follow_links_or_directory_cycles() {
        let root = temp_test_dir("empty-directory-links");
        fs::create_dir_all(&root).unwrap();
        assert!(is_effectively_empty_dir(&root).unwrap());
        fs::write(root.join(".DS_Store"), b"metadata").unwrap();
        assert!(is_effectively_empty_dir(&root).unwrap());
        let link = root.join("loop");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, &link).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let status = std::process::Command::new("cmd.exe")
                .raw_arg(format!("/c mklink /J \"{}\" \"{}\"", link.display(), root.display()))
                .output().expect("create directory junction");
            assert!(status.status.success());
        }
        assert!(!is_effectively_empty_dir(&link).unwrap());
        assert!(!is_effectively_empty_dir(&root).unwrap());
        assert!(delete_single_editor_project(&link).is_err());
        let result = remove_editor_project_dirs(&root, &["loop".to_string()], &["task".to_string()]);
        assert_eq!(result.failed_project_ids, vec!["loop".to_string()]);
        assert!(root.is_dir());
        #[cfg(unix)]
        fs::remove_file(&link).unwrap();
        #[cfg(windows)]
        fs::remove_dir(&link).unwrap();
        assert!(is_effectively_empty_dir(&root).unwrap());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn invalid_requests_are_rejected_before_spawning() {
        for (rate, channels, index) in [(0, 2, 0), (48_000, 3, 0), (48_000, 2, u64::MAX)] {
            assert!(decode_editor_preview_chunk(Path::new("not-a-program"), Path::new("/missing"), index, rate, channels).is_err());
        }
        assert!(decode_editor_preview_chunk(Path::new("not-a-program"), Path::new("relative.wav"), 0, 48_000, 2).is_err());
    }

    fn preview_wave_fixture(rate: u32) -> PathBuf {
        let mut pcm = Vec::new();
        for frame in 0..rate * 9 {
            let sample = ((frame % 997) as i16 - 498) * 40;
            pcm.extend_from_slice(&sample.to_le_bytes());
            pcm.extend_from_slice(&(-sample).to_le_bytes());
        }
        let mut wav = b"RIFF".to_vec();
        wav.extend_from_slice(&(pcm.len() as u32 + 36).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&rate.to_le_bytes());
        wav.extend_from_slice(&(rate * 4).to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
        wav.extend_from_slice(&pcm);
        let path = temp_test_dir("preview-chunks").with_extension("wav");
        std::fs::write(&path, wav).unwrap();
        path
    }

    #[test]
    fn consecutive_chunks_match_a_full_decode_without_missing_or_repeating_samples() {
        let ffmpeg = Path::new("ffmpeg");
        if Command::new(ffmpeg).arg("-version").output().is_err() {
            eprintln!("FFmpeg not on PATH; skipping native codec check");
            return;
        }
        for source_rate in [44_100, 48_000, 96_000] {
            let path = preview_wave_fixture(source_rate);
            for rate in [44_100, 48_000] {
                let full = Command::new(ffmpeg).args(["-v", "error", "-i"]).arg(&path)
                    .arg("-ar").arg(rate.to_string())
                    .args(["-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"]).output().unwrap();
                let pieces: Vec<_> = (0..3).map(|index| decode_editor_preview_chunk(ffmpeg, &path, index, rate, 2).unwrap()).collect();
                assert!(full.status.success());
                assert_eq!(pieces[0].len(), rate as usize * 4 * 2 * 4);
                assert_eq!(pieces[2].len(), rate as usize * 2 * 4);
                assert_eq!(pieces.concat(), full.stdout, "resampling {source_rate} to {rate} changed chunk samples");
            }
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn compressed_preview_chunks_keep_gapless_timing_and_sample_alignment() {
        let ffmpeg = Path::new("ffmpeg");
        if Command::new(ffmpeg).arg("-version").output().is_err() {
            eprintln!("FFmpeg not on PATH; skipping compressed codec check");
            return;
        }
        let wave = preview_wave_fixture(44_100);
        for (codec, extension) in [("libmp3lame", "mp3"), ("aac", "m4a"), ("aac", "aac"), ("libopus", "opus")] {
            let encoded = wave.with_extension(extension);
            let mut encoder = Command::new(ffmpeg);
            encoder.args(["-v", "error", "-y", "-i"]).arg(&wave).arg("-c:a").arg(codec);
            // Make the AAC fixture deterministic, without random perceptual noise.
            if codec == "aac" { encoder.args(["-aac_pns", "0"]); }
            let encoded_result = encoder.arg(&encoded).output().unwrap();
            if !encoded_result.status.success() {
                eprintln!("Encoder {codec} unavailable; skipping its fixture");
                continue;
            }
            for rate in [44_100, 48_000] {
                let full = Command::new(ffmpeg).args(["-v", "error", "-threads", "1", "-i"]).arg(&encoded)
                    .arg("-ar").arg(rate.to_string())
                    .args(["-ac", "2", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"])
                    .output().unwrap();
                assert!(full.status.success());
                let pieces: Vec<_> = (0..3).map(|index| decode_editor_preview_chunk(ffmpeg, &encoded, index, rate, 2).unwrap()).collect();
                let joined = pieces.concat();
                assert_eq!(joined.len(), full.stdout.len(), "{extension} at {rate} lost samples at a chunk boundary");
                let max_error = joined.chunks_exact(4).zip(full.stdout.chunks_exact(4))
                    .map(|(a, b)| (f32::from_le_bytes(a.try_into().unwrap()) - f32::from_le_bytes(b.try_into().unwrap())).abs())
                    .fold(0.0f32, f32::max);
                assert!(max_error < 0.00001, "{extension} at {rate} chunk alignment error: {max_error}");
            }
            fs::remove_file(&encoded).unwrap();
        }
        fs::remove_file(wave).unwrap();
    }

    #[test]
    fn strip_windows_verbatim_prefix_handles_drive_unc_and_regular_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\C:\Users\demo\pymss-core-update.log")),
            PathBuf::from(r"C:\Users\demo\pymss-core-update.log")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\server\share\pymss-core-plan.log")),
            PathBuf::from(r"\\server\share\pymss-core-plan.log")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"C:\plain\path.log")),
            PathBuf::from(r"C:\plain\path.log")
        );
    }

    #[test]
    fn filter_uncancelled_terminal_tasks_drops_tasks_finished_during_cooperative_stop() {
        let state = AppState::new();
        state.terminal_tasks.lock().unwrap().insert("state-done".into());
        let tracker = crate::python::worker::BackgroundTerminalState::default();
        tracker.mark_terminal("worker-done");
        let remaining = filter_uncancelled_terminal_tasks(
            vec!["state-done".into(), "worker-done".into(), "still-running".into()],
            &state,
            Some(&tracker),
        );
        assert_eq!(remaining, vec!["still-running".to_string()]);
    }

    #[test]
    fn bulk_relink_restores_live_missing_flag_for_existing_unreadable_sources() {
        let folder = tempfile::tempdir().unwrap();
        let broken_dir = folder.path().join("broken");
        let replacement_dir = folder.path().join("good");
        fs::create_dir_all(&broken_dir).unwrap();
        fs::create_dir_all(&replacement_dir).unwrap();
        let broken_a = broken_dir.join("vocals.wav");
        let broken_b = broken_dir.join("drums.wav");
        let good_a = replacement_dir.join("vocals.wav");
        let good_b = replacement_dir.join("drums.wav");
        fs::write(&broken_a, b"corrupt").unwrap();
        fs::write(&broken_b, b"corrupt").unwrap();
        fs::write(&good_a, b"good-vocals").unwrap();
        fs::write(&good_b, b"good-drums").unwrap();
        let mut project = serde_json::json!({ "sources": [
            {"id": "a", "path": broken_a, "relativePath": "vocals.wav", "missing": true},
            {"id": "b", "path": broken_b, "relativePath": "drums.wav", "missing": true}
        ] });
        enrich_editor_project_sources(&mut project);
        let sources = project["sources"].as_array_mut().unwrap();
        let live_missing: std::collections::HashSet<&str> = ["a", "b"].into_iter().collect();
        apply_live_missing_source_ids(sources, &live_missing);
        let (relinked, unresolved) =
            relink_missing_sources(sources, "a", good_a.to_str().unwrap(), true).unwrap();
        assert_eq!(relinked, 2);
        assert!(unresolved.is_empty());
        assert_eq!(sources[0]["path"], path_to_string(&good_a));
        assert_eq!(sources[1]["path"], path_to_string(&good_b));
    }

    #[test]
    fn discard_recording_files_removes_wav_and_partial_artifacts() {
        let dir = tempfile::tempdir().unwrap();
        for suffix in [".wav", ".pcm.partial", ".wav.partial"] {
            fs::write(dir.path().join(format!("rec_1{suffix}")), b"data").unwrap();
        }
        let other = dir.path().join("rec_2.pcm.partial");
        fs::write(&other, b"keep").unwrap();
        remove_recording_files(dir.path(), "rec_1").unwrap();
        for suffix in [".wav", ".pcm.partial", ".wav.partial"] {
            assert!(!dir.path().join(format!("rec_1{suffix}")).exists());
        }
        assert!(other.exists());
    }

    #[cfg(windows)]
    #[test]
    fn media_scan_compares_colliding_names_without_folding_distinct_files() {
        let root = tempfile::tempdir().unwrap();
        let names = ["K.wav", "K.wav", "İ.wav", "i\u{307}.wav"];
        let mut paths = Vec::new();
        for name in names {
            let path = root.path().join(name);
            fs::write(&path, name).unwrap();
            paths.push(path_to_string(&path));
        }
        paths.push(path_to_string(&root.path().join(".").join(names[0])));
        paths.push(path_to_string(&root.path().join("missing.wav")));
        paths.push(path_to_string(root.path()));
        paths.push(path_to_string(&root.path().join(".")));
        paths.push(path_to_string(&root.path().join("k.WAV")));
        let ids = tauri::async_runtime::block_on(media_path_representatives(paths)).unwrap();
        assert_eq!(ids, [0, 1, 2, 3, 0, 5, 6, 6, 0]);
    }

    #[test]
    fn media_scan_filters_files_without_pruning_directories() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("album.txt");
        fs::create_dir(&nested).unwrap();
        let video = nested.join("video.MKV");
        let audio = root.path().join("track.WAV");
        for path in [&video, &audio, &root.path().join("notes.txt")] {
            fs::write(path, b"").unwrap();
        }
        let paths = vec![path_to_string(root.path())];
        let media = scan_media_paths_sync(paths.clone(), false);
        assert_eq!(
            media.files,
            [path_to_string(&video), path_to_string(&audio)]
        );
        assert!(media.warnings.is_empty());
        let shallow = scan_audio_paths_sync(paths, false, true);
        assert_eq!(shallow.files, [path_to_string(&audio)]);
    }

    #[test]
    fn media_scan_preserves_first_owner_after_sorting() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("A");
        let b = root.path().join("B");
        fs::create_dir(&a).unwrap();
        fs::create_dir(&b).unwrap();
        let first = a.join("1.wav");
        let second = a.join("2.mkv");
        let last = b.join("1.wav");
        for file in [&first, &second, &last] {
            fs::write(file, b"").unwrap();
        }
        let paths = [&last, &first, &a, &last].map(|path| path_to_string(path));
        let result = scan_media_paths_sync(paths.to_vec(), true);
        assert_eq!(
            result.files,
            [&first, &second, &last].map(|path| path_to_string(path))
        );
        let sources = result.sources.unwrap();
        assert_eq!(sources[0].file_indices, [2]);
        assert_eq!(sources[1].file_indices, [0]);
        assert_eq!(
            serde_json::to_value(&sources[2]).unwrap(),
            serde_json::json!({
                "path": a, "kind": "directory", "fileIndices": [1], "warningIndices": [],
                "skippedDuplicateDir": false, "skippedDuplicates": 1
            })
        );
        assert!(sources[3].file_indices.is_empty());
        assert_eq!(sources[3].skipped_duplicates, 1);

        let reversed =
            scan_media_paths_sync(vec![path_to_string(&a), path_to_string(&first)], true);
        let sources = reversed.sources.unwrap();
        assert_eq!(sources[0].file_indices, [0, 1]);
        assert!(sources[1].file_indices.is_empty());
        assert_eq!(sources[1].skipped_duplicates, 1);
    }

    #[test]
    fn media_scan_distinguishes_empty_unsupported_and_missing_sources() {
        let root = tempfile::tempdir().unwrap();
        let unsupported = root.path().join("notes.txt");
        fs::write(&unsupported, b"").unwrap();
        let missing = root.path().join("missing.wav");
        let paths = vec![
            path_to_string(&unsupported),
            path_to_string(root.path()),
            path_to_string(&missing),
        ];
        let legacy = tauri::async_runtime::block_on(scan_media_paths(paths.clone(), None)).unwrap();
        let result = scan_media_paths_sync(paths.clone(), true);
        assert_eq!(
            serde_json::to_value(legacy).unwrap(),
            serde_json::json!({
                "files": [], "warnings": result.warnings
            })
        );
        assert_eq!(
            result.warnings,
            [
                format!("unsupported file: {}", paths[0]),
                format!("path not found: {}", paths[2])
            ]
        );
        let sources = serde_json::to_value(result.sources.unwrap()).unwrap();
        assert_eq!(sources[0]["kind"], "file");
        assert_eq!(sources[0]["warningIndices"], serde_json::json!([0]));
        assert_eq!(
            sources[1],
            serde_json::json!({
                "path": paths[1], "kind": "directory", "fileIndices": [], "warningIndices": [],
                "skippedDuplicateDir": false, "skippedDuplicates": 0
            })
        );
        assert_eq!(sources[2]["kind"], "unknown");
        assert_eq!(sources[2]["warningIndices"], serde_json::json!([1]));
    }

    #[test]
    fn media_scan_keeps_readable_members_alongside_depth_warnings() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("track.wav"), b"").unwrap();
        let mut nested = root.path().to_path_buf();
        for _ in 0..MAX_SCAN_DIR_DEPTH {
            nested.push("d");
        }
        fs::create_dir_all(nested).unwrap();
        let result = scan_media_paths_sync(vec![path_to_string(root.path())], true);
        assert_eq!(result.warnings.len(), 1);
        assert!(result.warnings[0].contains("maximum directory depth exceeded"));
        let sources = result.sources.unwrap();
        assert_eq!(sources[0].file_indices, [0]);
        assert_eq!(sources[0].warning_indices, [0]);
        assert!(!sources[0].skipped_duplicate_dir);
    }

    #[test]
    fn media_scan_preserves_first_directory_alias_without_rescanning() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        let parent = root.path().join("parent");
        let link = parent.join("link");
        fs::create_dir(&target).unwrap();
        fs::create_dir(&parent).unwrap();
        fs::write(target.join("track.wav"), b"").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let output = std::process::Command::new("cmd.exe")
                .current_dir(root.path())
                .raw_arg(r"/c mklink /J parent\link target")
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
        }
        let result =
            scan_media_paths_sync(vec![path_to_string(&parent), path_to_string(&target)], true);
        assert_eq!(result.files, [path_to_string(&link.join("track.wav"))]);
        let sources = result.sources.unwrap();
        assert_eq!(sources[0].file_indices, [0]);
        assert!(sources[1].skipped_duplicate_dir);
        assert_eq!(sources[1].skipped_duplicates, 0);
    }

    #[test]
    fn recursive_media_scan_enforces_depth_limit_and_skips_revisited_directories() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("a").join("b");
        fs::create_dir_all(&nested).unwrap();
        let song = nested.join("track.wav");
        fs::write(&song, b"audio").unwrap();

        let mut files = Vec::new();
        let mut warnings = Vec::new();
        let mut visited = std::collections::HashSet::new();
        // Pre-seeding canonical root simulates a symlink cycle pointing back to an ancestor.
        visited.insert(fs::canonicalize(root.path()).unwrap());
        collect_matching_files(
            root.path(),
            &is_media_file,
            &mut |file| files.push(file),
            &mut warnings,
            &mut visited,
            0,
        );
        assert!(files.is_empty());
        assert!(warnings.is_empty());

        // Starting at MAX_SCAN_DIR_DEPTH stops recursion cleanly with a warning.
        visited.clear();
        collect_matching_files(
            root.path(),
            &is_media_file,
            &mut |file| files.push(file),
            &mut warnings,
            &mut visited,
            MAX_SCAN_DIR_DEPTH,
        );
        assert!(files.is_empty());
        assert!(warnings
            .iter()
            .any(|w| w.contains("maximum directory depth exceeded")));

        let sibling = root.path().join("a.wav");
        fs::write(&sibling, b"").unwrap();
        let parent = path_to_string(root.path());
        let child = path_to_string(&nested);
        let result =
            scan_media_paths_sync(vec![parent.clone(), child.clone(), parent.clone()], true);
        assert_eq!(result.files.len(), 2);
        let sources = result.sources.unwrap();
        assert_eq!(sources[0].file_indices, [0, 1]);
        for source in &sources[1..] {
            assert!(matches!(source.kind, MediaSourceKind::Directory));
            assert!(source.skipped_duplicate_dir);
            assert_eq!(source.skipped_duplicates, 0);
            assert!(source.file_indices.is_empty());
        }

        let reversed = scan_media_paths_sync(vec![child, parent], true);
        assert_eq!(reversed.files, result.files);
        let sources = reversed.sources.unwrap();
        assert_eq!(
            reversed.files[sources[0].file_indices[0]],
            path_to_string(&song)
        );
        assert_eq!(
            reversed.files[sources[1].file_indices[0]],
            path_to_string(&sibling)
        );
        assert!(sources[1].skipped_duplicate_dir);
        assert_eq!(sources[1].skipped_duplicates, 0);
    }
}
