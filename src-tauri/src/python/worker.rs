use crate::error::{AppError, AppResult};
use crate::log_record::{legacy_stderr, LogRecord};
use crate::python::protocol::WorkerEnvelope;
use crate::session_log;
use crate::state::AppState;
use crate::storage;
use crate::studio_paths::{bundled_bin_candidates, embedded_python_from};
#[path = "runtime_selection.rs"]
mod runtime_selection;
pub(crate) use runtime_selection::EXTERNAL_RUNTIME_SUPPORTED;
use runtime_selection::*;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

#[path = "audio_output.rs"]
mod audio_output;

#[path = "runtime_native_paths.rs"]
mod runtime_native_paths;

#[path = "runtime_completion.rs"]
mod runtime_completion;
pub(crate) use runtime_completion::RuntimeMaintenanceCompletion;

#[path = "process_tree.rs"]
mod process_tree;
#[cfg(windows)]
pub(crate) use process_tree::kill_process_tree;
pub(crate) use process_tree::terminate_worker;

pub(crate) fn recover_audio_output_temps(app: &AppHandle) {
    if let Ok(directory) = storage::temp_dir(app) {
        std::thread::spawn(move || audio_output::recover(&directory.join("audio-output-cleanup")));
    }
}

fn requires_background_result(command: &str) -> bool {
    matches!(command, "export_editor_mix" | "manage_plugin" | "run_operation" | "install_runtime" | "rollback_runtime" | "runtime_gpu_probe" | "install_external_runtime")
}

fn take_cancelled_tasks(cancelled: &Mutex<HashSet<String>>, registered: &[String]) -> Vec<String> {
    let Ok(mut cancelled) = cancelled.lock() else { return Vec::new() };
    registered.iter().filter(|id| cancelled.remove(*id)).cloned().collect()
}

fn operation_output_directory(payload: &Value, default: &Path) -> AppResult<PathBuf> {
    let raw = match payload.get("outputDir") {
        None | Some(Value::Null) => "",
        Some(Value::String(value)) => value.as_str(),
        _ => return Err(AppError::Worker("outputDir must be a string".into())),
    };
    let path = PathBuf::from(raw);
    let directory = if raw.is_empty() {
        default.to_path_buf()
    } else if path.is_absolute() {
        path
    } else {
        default.parent().unwrap_or(default).join(path)
    };
    Ok(std::path::absolute(directory)?)
}

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
use process_tree::CREATE_NO_WINDOW;

const PYTHON_TERMINAL_LOG_PREFIX: &str = "__PYMSS_STUDIO_TERMINAL_LOG__";
static PROGRESS_LOG_TIMES: OnceLock<Mutex<HashMap<String, (Instant, u64)>>> = OnceLock::new();
static PAYLOAD_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub(crate) struct BackgroundTerminalState {
    state: Mutex<(HashSet<String>, bool)>,
    finished: Condvar,
}

impl BackgroundTerminalState {
    pub(crate) fn mark_terminal(&self, id: &str) {
        if let Ok(mut guard) = self.state.lock() {
            guard.0.insert(id.to_owned());
        }
    }

    pub(crate) fn mark_finished(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.1 = true;
            self.finished.notify_all();
        }
    }

    pub(crate) fn is_finished(&self) -> bool {
        self.state.lock().map(|guard| guard.1).unwrap_or(true)
    }

    pub(crate) fn wait_finished(&self, timeout: Duration) {
        let Ok(mut guard) = self.state.lock() else { return };
        let deadline = Instant::now() + timeout;
        while !guard.1 {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let Ok((next, timed_out)) = self.finished.wait_timeout(guard, remaining) else {
                return;
            };
            guard = next;
            if timed_out.timed_out() {
                break;
            }
        }
    }

    pub(crate) fn contains(&self, id: &str) -> bool {
        self.state.lock().map(|guard| guard.0.contains(id)).unwrap_or(false)
    }
}

struct BackgroundTask {
    command: String,
    runtime_tree: Option<Arc<process_tree::RuntimeProcessTree>>,
    completion: Option<Arc<RuntimeMaintenanceCompletion>>,
    inference_launch: Option<Arc<tauri::async_runtime::Mutex<()>>>,
    /// File the worker polls between chunks; creating it asks the task to stop on its own.
    cancel_request: Option<PathBuf>,
    terminal_state: Arc<BackgroundTerminalState>,
}
static BACKGROUND_TASKS: OnceLock<Mutex<HashMap<String, Arc<BackgroundTask>>>> = OnceLock::new();

fn deferred_terminal_command(command: &str) -> bool {
    matches!(command, "update_runtime_core" | "manage_plugin" | "install_runtime" | "rollback_runtime" | "runtime_gpu_probe")
}

fn transactional_runtime_command(command: &str) -> bool {
    matches!(command, "install_runtime" | "rollback_runtime")
}

fn supervised_runtime_command(command: &str) -> bool {
    transactional_runtime_command(command) || matches!(command, "runtime_gpu_probe" | "update_runtime_core")
}

fn core_update_preparation(command: &str, payload: &Value) -> bool {
    command == "update_runtime_core" && payload.get("prepareOnly").and_then(Value::as_bool) == Some(true)
}

fn runtime_transaction_recovery_required(command: &str, payload: &Value) -> bool {
    command == "rollback_runtime"
        || (command == "install_runtime" && payload.get("backend").and_then(Value::as_str).is_some_and(|backend| backend.trim().eq_ignore_ascii_case("rocm")))
        || (command == "update_runtime_core" && !core_update_preparation(command, payload))
}

fn mark_terminal_before_exit(command: &str) -> bool {
    // Native probes and core plans can report before descendant cleanup finishes.
    !matches!(command, "runtime_gpu_probe" | "update_runtime_core")
}

pub(crate) fn defers_task_cancellation(task_id: &str) -> bool {
    BACKGROUND_TASKS.get().and_then(|tasks| tasks.lock().ok())
        .and_then(|tasks| tasks.get(task_id).cloned())
        .is_some_and(|task| deferred_terminal_command(&task.command))
}

pub(crate) fn runtime_maintenance_completion(task_id: &str) -> Option<Arc<RuntimeMaintenanceCompletion>> {
    BACKGROUND_TASKS.get().and_then(|tasks| tasks.lock().ok())
        .and_then(|tasks| tasks.get(task_id).cloned()).and_then(|task| task.completion.clone())
}

pub(crate) fn background_terminal_state(task_id: &str) -> Option<Arc<BackgroundTerminalState>> {
    BACKGROUND_TASKS.get().and_then(|tasks| tasks.lock().ok())
        .and_then(|tasks| tasks.get(task_id).cloned())
        .map(|task| Arc::clone(&task.terminal_state))
}

pub(crate) fn wait_runtime_maintenance_completion(completion: Arc<RuntimeMaintenanceCompletion>) -> AppResult<()> {
    let result = completion.wait(Duration::from_secs(150), || {
        if let Ok(mut access) = RUNTIME_ACCESS.lock() {
            access.recovery_required = true;
            access.maintenance_cancel_timed_out = true;
        }
    });
    if result.is_err() {
        if let Ok(mut access) = RUNTIME_ACCESS.lock() {
            access.recovery_required = true;
            access.maintenance_cancel_timed_out |= result.as_ref().err()
                .is_some_and(|message| message.starts_with("RUNTIME_CANCEL_TIMEOUT:"));
        }
    }
    result.map_err(AppError::Worker)
}

pub(crate) fn cancel_runtime_maintenance_worker(
    task_id: &str, child: crate::state::SharedChild, completion: Arc<RuntimeMaintenanceCompletion>,
) -> AppResult<()> {
    let stopped = terminate_background_worker(task_id, &child);
    if let Err(error) = stopped {
        // cancel_task already records cancellation intent. Preserve a failed termination
        // so a later natural exit cannot turn the failed RPC into a successful ACK.
        let _ = completion.complete(Err(error.to_string()));
        return Err(error);
    }
    // The supervisor needs this same child mutex for wait before it can recover.
    wait_runtime_maintenance_completion(completion)
}

fn wait_runtime_worker(child: &crate::state::SharedChild) -> Option<std::process::ExitStatus> {
    loop {
        let status = { child.lock().ok()?.try_wait().ok()? };
        match status {
            Some(status) => return Some(status),
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

/// How long a cancelled inference worker may take to finish its current chunk and exit.
const COOPERATIVE_CANCEL_TIMEOUT: Duration = Duration::from_secs(8);

/// Cancellation request path for one inference request.
fn cancel_request_path(operation_id: &str) -> PathBuf {
    std::env::temp_dir().join(format!("pymss-studio-cancel-{}-{operation_id}", std::process::id()))
}

/// Names the cancellation request file in an inference payload.
fn attach_cancel_request(payload: &mut Value, path: &Path) -> AppResult<()> {
    payload
        .as_object_mut()
        .ok_or_else(|| AppError::Worker("invalid inference request".into()))?
        .insert("cancelFile".into(), Value::String(path.to_string_lossy().into_owned()));
    Ok(())
}

/// Asks an inference worker to stop after its current chunk and waits for it to exit.
///
/// Ending a process while GPU work is in flight makes the display driver reset the engine, which
/// also drops the WebView's GPU device and blanks the window until it is recreated.
fn stop_cooperatively(
    child: &crate::state::SharedChild,
    request: &Path,
    terminal_state: Option<&BackgroundTerminalState>,
) {
    if std::fs::write(request, b"").is_ok() {
        let deadline = Instant::now() + COOPERATIVE_CANCEL_TIMEOUT;
        while Instant::now() < deadline
            && !terminal_state.is_some_and(BackgroundTerminalState::is_finished)
        {
            let still_running = child
                .lock()
                .ok()
                .is_some_and(|mut guard| matches!(guard.try_wait(), Ok(None)));
            if !still_running {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let _ = std::fs::remove_file(request);
}

pub(crate) fn terminate_background_worker(
    task_id: &str,
    child: &crate::state::SharedChild,
) -> AppResult<()> {
    let task = BACKGROUND_TASKS.get().and_then(|tasks| tasks.lock().ok())
        .and_then(|tasks| tasks.get(task_id).cloned());
    if let Some(request) = task.as_ref().and_then(|task| task.cancel_request.as_deref()) {
        stop_cooperatively(child, request, task.as_ref().map(|task| task.terminal_state.as_ref()));
    }
    {
        let mut guard = child
            .lock()
            .map_err(|_| AppError::Worker("worker process lock poisoned".into()))?;
        terminate_worker(&mut guard)?;
    }
    if let Some(tree) = task.and_then(|task| task.runtime_tree.clone()) {
        tree.stop_and_confirm().map_err(|error| AppError::Worker(format!(
            "RUNTIME_PROCESS_EXIT_UNCONFIRMED: Runtime descendants could not be stopped: {error}"
        )))?;
    }
    Ok(())
}

// Core packages are updated in the active environment. Hold a shared lease for every worker
// using that interpreter, and an exclusive lease for pip, including the process-start window.
// GPU probes are also exclusive: model inference would compete for memory and skew diagnostics.
static RUNTIME_ACCESS: Mutex<RuntimeAccess> = Mutex::new(RuntimeAccess {
    users: 0,
    active_inferences: 0,
    updating: false,
    installing_plugins: 0,
    recovery_required: false,
    process_exit_unconfirmed: false,
    maintenance_cancel_timed_out: false,
});
// Application replacement also excludes bootstrap workers, which can otherwise keep
// importing modules from the old bundle while its directory is being replaced.
static APPLICATION_ACCESS: Mutex<RuntimeAccess> = Mutex::new(RuntimeAccess {
    users: 0,
    active_inferences: 0,
    updating: false,
    installing_plugins: 0,
    recovery_required: false,
    process_exit_unconfirmed: false,
    maintenance_cancel_timed_out: false,
});

pub(crate) fn acquire_application_update() -> AppResult<impl Drop> {
    let guard = acquire_runtime_access(&APPLICATION_ACCESS, "update_runtime_core")
        .map_err(|error| match error {
            AppError::Worker(message) if message.starts_with("RUNTIME_BUSY:") => AppError::Worker(
                "Wait for running audio and runtime operations to finish before updating the application.".into(),
            ),
            error => error,
        })?
        .ok_or_else(|| AppError::Worker("Unable to reserve the application for updating".into()))?;
    warm_infer::retire_idle_session()?;
    Ok(guard)
}

pub(crate) fn acquire_application_operation() -> AppResult<impl Drop + Send> {
    acquire_runtime_access(&APPLICATION_ACCESS, "application_operation")
        .map_err(|_| AppError::Worker("An application update is in progress. Wait for it to finish before starting another operation.".into()))?
        .ok_or_else(|| AppError::Worker("Unable to reserve the application for this operation".into()))
}

/// Stops the idle inference process on exit so its runtime files are released before an
/// installer that follows the update can replace them.
pub(crate) fn shutdown_idle_inference() {
    let _ = warm_infer::retire_idle_session();
}

pub(crate) fn acquire_plugin_source_update() -> AppResult<impl Drop> {
    let guard = acquire_runtime_access(&RUNTIME_ACCESS, "manage_plugin")?
        .ok_or_else(|| AppError::Worker("Unable to reserve plugin source configuration".into()))?;
    warm_infer::retire_idle_session()?;
    Ok(guard)
}

#[derive(Default)]
struct RuntimeAccess {
    users: usize,
    active_inferences: usize,
    updating: bool,
    installing_plugins: usize,
    recovery_required: bool,
    process_exit_unconfirmed: bool,
    maintenance_cancel_timed_out: bool,
}

impl RuntimeAccess {
    fn complete_supervision(&mut self, exclusive_maintenance: bool, error: Option<&str>, process_exit_unconfirmed: bool) {
        if let Some(error) = error {
            self.recovery_required = true;
            self.process_exit_unconfirmed |= process_exit_unconfirmed || error.contains("RUNTIME_PROCESS_EXIT_UNCONFIRMED");
        } else if exclusive_maintenance {
            self.recovery_required = false;
            self.process_exit_unconfirmed = false;
        }
        // Successful shared preparations cannot clear another task's failure.
    }
}

struct RuntimeAccessGuard<'a> {
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    external: Vec<Arc<std::fs::File>>,
    access: &'a Mutex<RuntimeAccess>,
    updating: bool,
    installing_plugins: bool,
    inference: bool,
}

impl Drop for RuntimeAccessGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut access) = self.access.lock() {
            if self.installing_plugins {
                access.installing_plugins -= 1;
            } else if self.updating {
                access.updating = false;
            } else {
                access.users -= 1;
                if self.inference {
                    access.active_inferences -= 1;
                }
            }
        }
    }
}

fn requires_bootstrap_python(command: &str) -> bool {
    matches!(
        command,
        "health"
            | "network_diagnostics"
            | "plugin_source_info"
            | "runtime_info"
            | "runtime_env_sizes"
            | "runtime_core_versions"
            | "install_runtime"
            | "runtime_install_plan"
            | "runtime_hardware_inventory"
            | "rollback_runtime"
            | "recover_runtime"
            | "activate_runtime"
            | "delete_runtime"
            | "update_runtime_core"
            | "remap_custom_model_paths"
            | "discover_external_runtimes"
            | "probe_external_runtime"
            | "install_external_runtime"
            | "remove_external_runtime"
    )
}

fn select_worker_python(
    command: &str,
    bootstrap_python: &str,
    active_runtime_python: Option<String>,
) -> AppResult<String> {
    if requires_bootstrap_python(command) {
        return Ok(bootstrap_python.to_string());
    }
    if let Some(python) = active_runtime_python {
        return Ok(python);
    }
    if command == "test_connection" {
        return Ok(bootstrap_python.to_string());
    }
    Err(AppError::Worker(
        "No active runtime environment is installed. Open Settings to install one before running this operation."
            .into(),
    ))
}

fn acquire_runtime_access<'a>(
    access: &'a Mutex<RuntimeAccess>,
    command: &str,
) -> AppResult<Option<RuntimeAccessGuard<'a>>> {
    let installing_plugins = command == "install_plugin";
    let updating = matches!(command, "sync_catalog_configs" | "update_runtime_core" | "manage_plugin" | "manage_optional_package" | "activate_runtime" | "delete_runtime" | "install_runtime" | "rollback_runtime" | "recover_runtime" | "runtime_gpu_probe" | "install_external_runtime" | "remove_external_runtime");
    let inference = !installing_plugins && !updating && matches!(command, "infer" | "infer_workflow" | "run_operation");
    if !updating && matches!(command, "health" | "network_diagnostics" | "plugin_source_info" | "runtime_core_versions") {
        return Ok(None);
    }
    let mut state = access
        .lock()
        .map_err(|_| AppError::Worker("runtime access lock poisoned".into()))?;
    if state.maintenance_cancel_timed_out {
        return Err(AppError::Worker(runtime_completion::CANCEL_COMPLETION_TIMEOUT.into()));
    }
    if state.process_exit_unconfirmed {
        return Err(AppError::Worker("RUNTIME_PROCESS_EXIT_UNCONFIRMED: Runtime processes may still be running. Restart the application after closing runtime processes.".into()));
    }
    if state.recovery_required && !matches!(command, "install_runtime" | "rollback_runtime" | "recover_runtime") {
        return Err(AppError::Worker("RUNTIME_RECOVERY_REQUIRED: Runtime recovery failed. Recover the runtime before starting another operation.".into()));
    }
    if state.updating || ((updating || installing_plugins) && state.users > 0)
        || (!installing_plugins && state.installing_plugins > 0) {
        return Err(AppError::Worker(
            "RUNTIME_BUSY: The runtime is in use. Wait for running operations to finish before updating core packages or starting another operation.".into(),
        ));
    }
    if installing_plugins {
        state.installing_plugins += 1;
    } else if updating {
        state.updating = true;
    } else {
        state.users += 1;
        if inference {
            state.active_inferences += 1;
        }
    }
    Ok(Some(RuntimeAccessGuard { access, updating, installing_plugins, inference, #[cfg(any(windows, target_os = "macos", target_os = "linux"))] external: Vec::new() }))
}

fn worker_scratch(command: &str, payload: &Value) -> std::io::Result<Option<tempfile::TempDir>> {
    let prefix = if matches!(command, "run_operation" | "infer_workflow") {
        "pymss-worker-audio-"
    } else if core_update_preparation(command, payload) {
        "pymss-worker-runtime-"
    } else { return Ok(None); };
    tempfile::Builder::new().prefix(prefix).tempdir().map(Some)
}

fn query_timeout(command: &str) -> Option<std::time::Duration> {
    let seconds = match command {
        "env_info" | "plugin_marketplace" | "list_nodes" | "describe_operation" => {
            90
        }
        // ROCm overview checks include a bounded import probe and a separate
        // supervised GPU kernel check; allow both to return structured failures.
        "runtime_info" => 300,
        // An incomplete environment can require a full Python probe before disk usage is measured.
        "runtime_env_sizes" => 180 + 180,
        // Legacy ROCm plans and recovery may also run the 180-second Python probe.
        "runtime_install_plan" => 210,
        "prepare_catalog_configs" => 180,
        "audio_metadata" => 90,
        "runtime_hardware_inventory" => 90,
        "runtime_gpu_probe_report" => 15,
        // An initialization script and a vendor extension import are bounded separately.
        "probe_external_runtime" => 270,
        "discover_external_runtimes" => 15,
        "recover_runtime" => 240,
        _ => return None,
    };
    Some(std::time::Duration::from_secs(seconds))
}

fn runtime_access_command<'a>(command: &'a str, payload: &Value) -> &'a str {
    if core_update_preparation(command, payload) {
        return "prepare_runtime_core_update";
    }
    if command == "plugin_marketplace" && (payload.get("recoverBinding").and_then(Value::as_bool) == Some(true)
        || payload.get("forceVerify").and_then(Value::as_bool) == Some(true)) {
        return "manage_plugin";
    }
    if command == "manage_plugin" {
        match payload.get("action").and_then(Value::as_str) {
            Some("install") => return "install_plugin",
            Some("check_updates") => return "check_plugin_updates",
            _ => {},
        }
    }
    command
}

fn runtime_release_event(command: &str, payload: &Value) -> Option<Value> {
    // Binding recovery observes its own response. Broadcasting its release would
    // repeatedly restart recovery while an external transaction remains pending.
    if command == "plugin_marketplace" && (payload.get("recoverBinding").and_then(Value::as_bool) == Some(true)
        || payload.get("forceVerify").and_then(Value::as_bool) == Some(true)) {
        return None;
    }
    Some(serde_json::json!({ "type": "runtime_access_released", "payload": { "command": command } }))
}

fn runtime_idle_release_event(access: &Mutex<RuntimeAccess>, event: Option<Value>) -> Option<Value> {
    // One reader finishing does not admit exclusive recovery while another reader
    // is still running. Wake recovery only when the last runtime user has left.
    event.filter(|_| access.lock().is_ok_and(|state| {
        !state.updating && state.users == 0 && state.installing_plugins == 0
    }))
}

fn has_pending_runtime_transaction(app: &AppHandle) -> AppResult<bool> {
    let mut roots = vec![storage::runtime_envs_dir(app)?];
    roots.extend(bundled_runtime_envs_dir(app)?);
    Ok(roots.iter().any(|root| root.join(".rocm-transaction.json").exists() || root.join(".overlay-activation.json").exists()))
}

fn recovery_query(command: &str) -> bool {
    matches!(command, "runtime_info" | "runtime_env_sizes" | "runtime_install_plan")
}

fn acquire_worker_runtime_access(app: &AppHandle, command: &str, payload: &Value) -> AppResult<Option<RuntimeAccessGuard<'static>>> {
    let access_command = if recovery_query(command) && has_pending_runtime_transaction(app)? {
        "recover_runtime"
    } else { runtime_access_command(command, payload) };
    let guard = acquire_runtime_access(&RUNTIME_ACCESS, access_command)?;
    // The idle inference process holds a shared runtime lease, so it must stop before this
    // process takes the exclusive one.
    if guard.as_ref().is_some_and(|guard| guard.updating || guard.installing_plugins)
        || command == "run_operation"
    {
        warm_infer::retire_idle_session()?;
    }
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    let guard = if let Some(mut guard) = guard {
        use crate::cli_access::{resource, RUNTIME, MODELS};
        let root = storage::runtime_envs_dir(app)?;
        let lease = if guard.installing_plugins {
            // Studio permits simultaneous plugin downloads in one process. They
            // share a single exclusive OS lease and release it after the last one.
            static INSTALLS: Mutex<std::sync::Weak<std::fs::File>> = Mutex::new(std::sync::Weak::new());
            let mut current = INSTALLS.lock().map_err(|_| AppError::Worker("Plugin access lock poisoned".into()))?;
            if let Some(lease) = current.upgrade() { lease } else {
                let lease = Arc::new(resource(&root, RUNTIME, true)?);
                *current = Arc::downgrade(&lease);
                lease
            }
        } else { Arc::new(resource(&root, RUNTIME, guard.updating)?) };
        guard.external.push(lease);
        if matches!(
            command,
            "import_custom_model" | "unregister_custom_model" | "relink_custom_model"
                | "remap_custom_model_paths" | "cleanup_model_residual_files" | "sync_catalog_configs"
        ) {
            guard.external.push(Arc::new(resource(&storage::settings_dir(app)?, MODELS, true)?));
        }
        Some(guard)
    } else { None };
    Ok(guard)
}

pub(crate) fn background_inference_launch(task_id: &str) -> Option<Arc<tauri::async_runtime::Mutex<()>>> {
    let tasks = BACKGROUND_TASKS.get()?.lock().ok()?;
    tasks.get(task_id)?.inference_launch.clone()
}

fn worker_path(app: &AppHandle) -> AppResult<PathBuf> {
    // Development builds must execute the workspace worker directly. Tauri's copied
    // resource directory is not refreshed while the dev process is running and can
    // otherwise leave Python modules out of sync with the frontend and Rust code.
    if storage::is_development_executable() {
        let path = dev_worker_path();
        if path.exists() {
            return Ok(path);
        }
    }

    if let Ok(resource) = app.path().resource_dir() {
        if let Some(path) = resource_worker_path(&resource) {
            return Ok(path);
        }
    }

    let exe_dir = std::env::current_exe()?
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let portable_worker = exe_dir.join("python").join("worker.py");
    if portable_worker.exists() {
        return Ok(portable_worker);
    }

    if storage::is_development_executable() {
        // Fallback: try cwd (for backward compatibility)
        let cwd = std::env::current_dir()?;
        Ok(cwd.join("python").join("worker.py"))
    } else {
        Ok(portable_worker)
    }
}

fn resource_worker_path(resource: &Path) -> Option<PathBuf> {
    storage::resource_roots(resource)
        .into_iter()
        .map(|root| root.join("python").join("worker.py"))
        .chain(std::iter::once(resource.join("worker.py")))
        .find(|path| path.exists())
}

fn dev_workspace_root() -> PathBuf {
    // CARGO_MANIFEST_DIR is set at compile time to pymss-desktop/src-tauri.
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn dev_worker_path() -> PathBuf {
    dev_workspace_root().join("python").join("worker.py")
}

fn embedded_python_path(app: &AppHandle) -> AppResult<Option<PathBuf>> {
    let resource = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()?
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    Ok(embedded_python_from(
        resource.as_deref(),
        &exe_dir,
        cfg!(windows),
    ))
}

fn bootstrap_python_path(app: &AppHandle) -> AppResult<String> {
    if let Ok(value) = std::env::var("PYMSS_STUDIO_PYTHON") {
        let path = PathBuf::from(&value);
        if path.is_relative() {
            if let Ok(cwd) = std::env::current_dir() {
                let abs = cwd.join(&path);
                if abs.exists() {
                    return Ok(abs.to_string_lossy().to_string());
                }
            }
            let dev_root = dev_workspace_root();
            let abs_dev = dev_root.join(&path);
            if abs_dev.exists() {
                return Ok(abs_dev.to_string_lossy().to_string());
            }
        }
        return Ok(value);
    }
    if let Some(embedded) = embedded_python_path(app)? {
        #[cfg(target_os = "linux")]
        if !storage::is_development_executable()
            && std::env::var_os("APPIMAGE").is_some_and(|path| Path::new(&path).is_file())
        {
            let runtime = embedded.parent().and_then(Path::parent)
                .ok_or_else(|| AppError::Worker("Invalid bundled Python path".into()))?;
            let cached = super::bootstrap_cache::cached_python(
                runtime, &storage::data_root_dir(app)?, env!("CARGO_PKG_VERSION"),
            )?;
            return Ok(cached.to_string_lossy().into_owned());
        }
        return Ok(embedded.to_string_lossy().to_string());
    }
    if cfg!(windows) {
        Ok("python".to_string())
    } else {
        Ok("python3".to_string())
    }
}

fn bundled_runtime_envs_dir(app: &AppHandle) -> AppResult<Option<PathBuf>> {
    let user_runtime = storage::runtime_envs_dir(app)?.canonicalize().ok();
    Ok(distinct_bundled_runtime_env(
        user_runtime,
        storage::bundled_runtime_envs_dir(app)?,
    ))
}

pub(crate) fn bundled_bin_dirs(app: &AppHandle) -> AppResult<Vec<PathBuf>> {
    let resource = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()?
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    Ok(bundled_bin_candidates(resource.as_deref(), &exe_dir)
        .into_iter()
        .filter(|dir| dir.is_dir())
        .collect())
}

fn default_output_dir(app: &AppHandle) -> AppResult<PathBuf> {
    storage::outputs_dir(app)
}

fn make_payload_file(command: &str, task_id: Option<&str>, payload: Value) -> AppResult<PathBuf> {
    let mut path = std::env::temp_dir();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or_default();
    let sequence = PAYLOAD_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    path.push(format!(
        "pymss-studio-payload-{}-{}-{}-{}-{}.json",
        command,
        task_id.unwrap_or("once"),
        std::process::id(),
        stamp,
        sequence
    ));
    let mut file = std::fs::File::create(&path)?;
    file.write_all(serde_json::to_string(&payload)?.as_bytes())?;
    Ok(path)
}

fn apply_plugin_source_override(cmd: &mut Command, developer_mode: bool, source: &Value) -> AppResult<()> {
    cmd.env_remove("PYMSS_STUDIO_PLUGIN_SOURCE_OVERRIDE");
    if developer_mode && !source.is_null() {
        cmd.env("PYMSS_STUDIO_PLUGIN_SOURCE_OVERRIDE", serde_json::to_string(source)?);
    }
    Ok(())
}

/// Only the model list downloads catalog updates. Every worker is a new process, so on a network
/// that cannot reach the catalog each separation would otherwise wait for the request to time out.
/// Other commands read the cache the model list wrote, or the packaged catalog.
fn refreshes_model_catalog(command: &str) -> bool {
    command == "list_models"
}

fn apply_plugin_marketplace_source(cmd: &mut Command, source: Option<&Value>) {
    let preference = source.and_then(Value::as_str)
        .filter(|value| matches!(*value, "github" | "gitcode"))
        .unwrap_or("auto");
    cmd.env("PYMSS_PLUGINS_SOURCE", preference);
}

fn build_worker_command(
    app: &AppHandle,
    command: &str,
    payload_file: Option<&PathBuf>,
    task_id: Option<&str>,
    operation_id: &str,
) -> AppResult<Command> {
    let worker = worker_path(app)?;
    let bootstrap_python = runtime_native_paths::command_executable(Path::new(&bootstrap_python_path(app)?))
        .to_string_lossy().into_owned();
    let settings = storage::read_app_store(app, "app-settings")?;
    let developer_mode = settings.get("developerMode").and_then(Value::as_bool) == Some(true);
    // Runtime management must never run inside the environment it is managing: the bootstrap
    // interpreter is the only one guaranteed to exist while an environment is being built,
    // switched, or deleted.
    let root = storage::runtime_envs_dir(app)?;
    let bundled = bundled_runtime_envs_dir(app)?;
    let active_runtime_python = if requires_bootstrap_python(command) {
        None
    } else {
        active_python(&root, bundled.as_deref(), developer_mode)?
    };
    let active_overlay = active_runtime_python
        .as_deref()
        .and_then(|python| active_overlay(&root, bundled.as_deref(), python));
    let external_registration = active_runtime_python.as_deref().and_then(|python| {
        active_external_registration(&root, &root.join("active-runtime.json"), python, developer_mode)
    });
    // A registered environment can live in any directory, so its probed torch build decides.
    let runtime_backend = match &external_registration {
        Some(registration) => registration.torch_backend.clone(),
        None => active_runtime_python.as_deref().and_then(interpreter_backend_name),
    };
    let xpu_amp = xpu_fp16_amp(
        runtime_backend.as_deref(),
        std::env::var("PYMSS_AMP").ok().as_deref(),
    );
    let python = select_worker_python(command, &bootstrap_python, active_runtime_python)?;
    let mut managed_roots = vec![root];
    managed_roots.extend(bundled);
    runtime_native_paths::reject_reserved_interpreter(Path::new(&python), &managed_roots)?;
    runtime_native_paths::reject_reserved_interpreter(Path::new(&bootstrap_python), &managed_roots)?;
    runtime_native_paths::reject_managed_bootstrap(Path::new(&bootstrap_python), &managed_roots)?;
    if !requires_bootstrap_python(command) {
        runtime_native_paths::reject_pending_environment(Path::new(&python), &managed_roots)?;
    }
    let python_for_log = python.clone();
    let worker_for_log = worker.clone();
    let mut cmd = Command::new(&python);
    #[cfg(unix)]
    if command == "manage_plugin" {
        process_tree::configure_worker(&mut cmd);
    }
    isolate_python_environment(&mut cmd, &storage::temp_dir(app)?);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.arg(worker)
        .arg(command)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("PYTHONUTF8", "1")
        .env("PYMSS_STUDIO_LOG_TRANSPORT", "protocol")
        .env(
            "PYMSS_STUDIO_DEBUG_LOG",
            if session_log::verbose_logging_enabled() {
                "1"
            } else {
                "0"
            },
        )
        .env("PYMSS_STUDIO_BOOTSTRAP_PYTHON", &bootstrap_python)
        .env("PYMSS_STUDIO_ALLOW_DEBUG_RUNTIME_OVERRIDE", if developer_mode { "1" } else { "0" });
    if let Some(value) = xpu_amp {
        cmd.env("PYMSS_AMP", value);
    }
    cmd
        .env(
            "PYMSS_STUDIO_DEFAULT_OUTPUT_DIR",
            default_output_dir(app)?.to_string_lossy().to_string(),
        );
    if let Some(overlay) = active_overlay {
        cmd.env("PYTHONPATH", overlay.to_string_lossy().to_string());
    }
    // Source overrides belong to developer settings and affect only new workers.
    let source = if developer_mode { storage::read_app_store(app, "plugin-source")? } else { Value::Null };
    apply_plugin_source_override(&mut cmd, developer_mode, &source)?;
    apply_plugin_marketplace_source(&mut cmd, settings.get("pluginSource"));
    // The collector owns persistence and terminal output. Never inherit legacy file writers.
    cmd.env_remove("PYMSS_STUDIO_AUDIO_TEMP_TOKEN")
        .env_remove("PYMSS_STUDIO_AUDIO_TEMP_STATE")
        .env_remove("PYMSS_STUDIO_SESSION_LOG")
        .env_remove("PYMSS_STUDIO_PERSISTENT_LOG")
        .env_remove("PYMSS_STUDIO_TERMINAL_LOG");
    if let Ok(dir) = storage::runtime_envs_dir(app) {
        cmd.env(
            "PYMSS_STUDIO_RUNTIME_ENVS_DIR",
            dir.to_string_lossy().to_string(),
        );
    }
    if let Ok(file) = storage::active_runtime_file(app) {
        cmd.env(
            "PYMSS_STUDIO_ACTIVE_RUNTIME_FILE",
            file.to_string_lossy().to_string(),
        );
    }
    if let Some(dir) = bundled_runtime_envs_dir(app)? {
        cmd.env(
            "PYMSS_STUDIO_BUNDLED_RUNTIME_ENVS_DIR",
            dir.to_string_lossy().to_string(),
        );
    }
    apply_proxy_env(app, &mut cmd);
    let mut tool_dirs = if cfg!(windows) {
        runtime_native_paths::native_directories(Path::new(&python))?
    } else { Vec::new() };
    tool_dirs.extend(bundled_bin_dirs(app)?);
    let inherited_path = runtime_native_paths::clean_managed_rocm_path(std::env::var("PATH").ok(), &managed_roots);
    if let Some(path) = prepend_path(inherited_path, tool_dirs) {
        cmd.env("PATH", path);
    }
    #[cfg(target_os = "macos")]
    {
        let embedded = embedded_python_path(app)?;
        crate::studio_paths::apply_macos_python_home(&mut cmd, Path::new(&python), embedded.as_deref());
        if let Some((conf, modules)) = crate::studio_paths::bundled_openssl_paths(&bundled_bin_dirs(app)?) {
            cmd.env("PYMSS_STUDIO_OPENSSL_CONF", conf)
                .env("PYMSS_STUDIO_OPENSSL_MODULES", modules);
        }
    }
    if let Ok(models_dir) = storage::models_dir(app) {
        cmd.env("PYMSS_MODEL_DIR", models_dir.to_string_lossy().to_string());
    }
    // Keep the custom-model registry with the app's own state rather than in pymss's default
    // ~/.cache location, so a portable install carries its imported models with it.
    // pymss reads this at import time, which is why it has to be set before spawning.
    if let Ok(file) = storage::user_models_file(app) {
        cmd.env("PYMSS_USER_MODELS", file.to_string_lossy().to_string());
    }
    // Same reasoning for the downloaded model catalog cache (pymss defaults to ~/.cache/pymss).
    if let Ok(dir) = storage::settings_dir(app).map(|dir| dir.join("model-catalog")) {
        cmd.env("PYMSS_CATALOG_CACHE_DIR", dir.to_string_lossy().to_string());
    }
    if !refreshes_model_catalog(command) {
        cmd.env("PYMSS_CATALOG_OFFLINE", "1");
    }
    if let Ok(dir) = storage::data_root_dir(app).map(|root| root.join("debug")) {
        cmd.env("PYMSS_STUDIO_DEBUG_DIR", dir.to_string_lossy().to_string());
    }
    if let Some(registration) = &external_registration {
        #[cfg(target_os = "linux")]
        detach_appimage_libraries(&mut cmd, std::env::var_os("APPDIR").as_deref());
        apply_captured_environment(&mut cmd, &registration.environment);
    }
    if let Some(path) = payload_file {
        cmd.arg("--payload").arg(path);
    }
    session_log::append(
        app,
        "DEBUG",
        "worker.command",
        vec![
            ("command", command.to_string()),
            ("taskId", task_id.unwrap_or_default().to_string()),
            ("operationId", operation_id.to_string()),
            ("python", python_for_log),
            ("worker", worker_for_log.to_string_lossy().to_string()),
            (
                "payloadFile",
                payload_file
                    .map(|path| path.to_string_lossy().to_string())
                    .unwrap_or_default(),
            ),
        ],
    );
    Ok(cmd)
}

fn normalize_proxy_url(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.contains("://") {
        return trimmed.to_string();
    }
    format!("http://{}", trimmed)
}

fn apply_proxy_env(app: &AppHandle, cmd: &mut Command) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let Ok(proxy) = state.proxy_settings.lock() else {
        return;
    };
    let config = serde_json::json!({
        "mode": proxy.mode,
        "url": proxy.url,
        "bypass": proxy.bypass,
    });
    cmd.env("PYMSS_STUDIO_PROXY_CONFIG", config.to_string());
    match proxy.mode.as_str() {
        "none" => {
            cmd.env("PYMSS_STUDIO_PROXY_MODE", "none")
                .env("NO_PROXY", "*")
                .env("HTTP_PROXY", "")
                .env("HTTPS_PROXY", "")
                .env("http_proxy", "")
                .env("https_proxy", "");
        }
        "custom" => {
            let url = normalize_proxy_url(proxy.url.trim());
            if !url.is_empty() {
                cmd.env("HTTP_PROXY", &url)
                    .env("HTTPS_PROXY", &url)
                    .env("http_proxy", &url)
                    .env("https_proxy", &url)
                    .env("PYMSS_STUDIO_PROXY_MODE", "custom");
            }
            let bypass = proxy.bypass.trim();
            if !bypass.is_empty() {
                cmd.env("NO_PROXY", bypass).env("no_proxy", bypass);
            }
        }
        "system" => {
            cmd.env("PYMSS_STUDIO_PROXY_MODE", "system");
        }
        _ => {
            cmd.env("PYMSS_STUDIO_PROXY_MODE", "system");
        }
    }
}

fn emit_worker_stderr(app: &AppHandle, line: String, command: &str, operation_id: &str) {
    let mut record = legacy_stderr(&line);
    record.context.insert("command".into(), command.into());
    record.context.insert("operationId".into(), operation_id.into());
    let record = session_log::append_record(app, record);
    let _ = app.emit(
        "pymss://worker-event",
        serde_json::json!({
            "type": "worker_stderr",
            "payload": { "message": record.message, "level": record.level, "logRecord": record }
        }),
    );
}

fn forward_python_terminal_log(app: &AppHandle, line: &str) -> bool {
    let Some(line) = line.strip_prefix(PYTHON_TERMINAL_LOG_PREFIX) else {
        return false;
    };
    session_log::append_record(app, legacy_stderr(line));
    true
}

fn batch_stderr_record(task_ids: &[String], line: &str) -> LogRecord {
    let mut record = legacy_stderr(line);
    bind_batch_tasks(&mut record, task_ids);
    record
}

fn bind_batch_tasks(record: &mut LogRecord, task_ids: &[String]) {
    match task_ids {
        [] => {}
        [id] => record.task_id = Some(id.clone()),
        ids => {
            let count = ids.len().min(session_log::MAX_CONTEXT_ARRAY_ITEMS);
            record.context.insert("taskIds".into(), serde_json::json!(&ids[..count]));
            if count < ids.len() {
                record.context.insert("taskIdsOmitted".into(), (ids.len() - count).into());
            }
        }
    }
}

fn emit_batch_stderr(app: &AppHandle, task_ids: &[String], line: String) {
    // A shared stderr pipe (including tqdm) cannot identify the current file.
    // Keep one session record. Per-file messages already arrive via the protocol.
    let record = session_log::append_record(app, batch_stderr_record(task_ids, &line));
    if let Some(task_id) = &record.task_id {
        let _ = app.emit(
            "pymss://worker-event",
            serde_json::json!({
                "type": "task_log", "taskId": task_id,
                "payload": { "level": record.level, "message": record.message, "logRecord": record }
            }),
        );
    }
}

fn native_fault_status(line: &str) -> Option<i32> {
    let reason = line.trim().strip_prefix("Windows fatal exception: ")?;
    let status = match reason {
        "access violation" => 0xC0000005_u32,
        "illegal instruction" => 0xC000001D_u32,
        _ => {
            let hex = reason.strip_prefix("code 0x")?;
            if hex.len() != 8 { return None; }
            u32::from_str_radix(hex, 16).ok()?
        }
    };
    Some(status as i32)
}

fn native_worker_failure(code: Option<i32>, fault: Option<i32>) -> Option<String> {
    // Windows faulthandler can report the native status but exit through the CRT
    // with code 3. Retain that status independently of the bounded stderr tail.
    // Handled first-chance faults can also print a header before an unrelated
    // Python failure, so ordinary exit codes must keep their existing meaning.
    let fault = if code == Some(3) { fault } else { None };
    for code in [code, fault].into_iter().flatten() {
        let status = code as u32;
        let reason = match status {
            0xC0000005 => "Windows access violation",
            0xC000001D => "Windows illegal instruction",
            0xC0000409 => "Windows fail-fast termination",
            0xC0000374 => "Windows heap corruption",
            _ => continue,
        };
        return Some(format!("{reason} (0x{status:08X})"));
    }
    None
}

/// A fatal signal is the only record of crashes that bypass Python's faulthandler,
/// such as the SIGTRAP raised when a native library cannot initialize on this system.
/// Termination requested by Studio (SIGKILL/SIGTERM) is not a crash.
fn native_signal_failure(status: &ExitStatus) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        let signal = status.signal()?;
        let reason = match signal {
            libc::SIGTRAP => "Trace/breakpoint trap (SIGTRAP)",
            libc::SIGABRT => "Abort (SIGABRT)",
            libc::SIGSEGV => "Segmentation fault (SIGSEGV)",
            libc::SIGBUS => "Bus error (SIGBUS)",
            libc::SIGILL => "Illegal instruction (SIGILL)",
            libc::SIGFPE => "Floating-point exception (SIGFPE)",
            _ => return None,
        };
        Some(format!("{reason}, signal {signal}"))
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        None
    }
}

fn worker_stage(envelope: &WorkerEnvelope, fallback_task_id: &str) -> Option<(String, String)> {
    if !matches!(envelope.event_type.as_str(), "task_stage" | "runtime_gpu_probe_stage") { return None; }
    let stage = envelope.payload.get("stage")?.as_str()?;
    if stage.is_empty() || stage.len() > 64 || !stage.bytes().all(|value| value.is_ascii_lowercase() || value.is_ascii_digit() || value == b'_') {
        return None;
    }
    Some((envelope.task_id.as_deref().unwrap_or(fallback_task_id).to_string(), stage.to_string()))
}

fn emit_task_error_to_all(app: &AppHandle, task_ids: &[String], message: String) {
    emit_task_error_details_to_all(app, task_ids, message, None, Value::Null);
}

fn emit_task_error_details_to_all(app: &AppHandle, task_ids: &[String], message: String,
    code: Option<&str>, details: Value) {
    let record = batch_error_record(task_ids, &message, code, &details);
    let record = session_log::append_record(app, record);
    let payload = task_error_payload(record, code, details);
    broadcast_existing_task_error(app, task_ids, payload);
}

fn batch_error_record(task_ids: &[String], message: &str, code: Option<&str>, details: &Value) -> LogRecord {
    let mut record = LogRecord::new("studio", Some("error"), "studio.worker", "worker.failed", message);
    if let Some(details) = details.as_object() { record.context.extend(details.clone()); }
    if let Some(code) = code { record.context.insert("code".into(), code.into()); }
    bind_batch_tasks(&mut record, task_ids);
    record
}

fn task_error_payload(mut record: LogRecord, code: Option<&str>, details: Value) -> Value {
    record.context.remove("taskIds");
    record.context.remove("taskIdsOmitted");
    let mut payload = serde_json::json!({ "message": record.message, "logRecord": record });
    if let Some(code) = code { payload["code"] = code.into(); }
    if !details.is_null() { payload["extra"] = details; }
    payload
}

fn existing_task_error_payload(envelope: &WorkerEnvelope) -> Value {
    let mut payload = serde_json::json!({ "message": worker_error_message(envelope), "logRecord": null });
    // The collector has already attached the sanitized detail and device diagnostics.
    for key in ["logRecord", "code"] {
        if let Some(value) = envelope.payload.get(key) {
            payload[key] = value.clone();
        }
    }
    if let Some(context) = payload.pointer_mut("/logRecord/context").and_then(Value::as_object_mut) {
        context.remove("taskIds");
        context.remove("taskIdsOmitted");
    }
    payload
}

fn broadcast_existing_task_error(app: &AppHandle, task_ids: &[String], payload: Value) {
    // The collector already owns the original record. Reuse one task-scoped payload.
    let mut event = serde_json::json!({ "type": "error", "payload": payload });
    for task_id in task_ids {
        event["taskId"] = task_id.as_str().into();
        let _ = app.emit("pymss://worker-event", &event);
    }
}

fn worker_error_message(envelope: &WorkerEnvelope) -> String {
    envelope
        .payload
        .get("message")
        .and_then(Value::as_str)
        .filter(|message| !message.trim().is_empty())
        .unwrap_or("Worker failed")
        .to_string()
}

fn is_log_envelope(envelope: &WorkerEnvelope) -> bool {
    matches!(
        envelope.event_type.as_str(),
        "worker_log"
            | "task_log"
            | "download_log"
            | "optional_package_log"
            | "runtime_install_log"
            | "runtime_core_update_log"
            | "external_runtime_log"
    )
}

fn bind_operation_scope(record: &mut LogRecord, operation_id: Option<&str>, fallback_task_id: Option<&str>) {
    if let Some(id) = operation_id {
        record.context.insert("operationId".into(), id.into());
    }
    if record.task_id.is_none() && record.request_id.is_none()
        && record.context.get("taskScope").and_then(Value::as_str) != Some("operation") {
        record.task_id = fallback_task_id.map(str::to_string);
    }
}

fn bind_log_envelope_scope(record: &mut LogRecord, envelope: &WorkerEnvelope) {
    if record.task_id.is_none()
        && record.context.get("taskScope").and_then(Value::as_str) != Some("operation") {
        record.task_id = envelope.task_id.clone();
    }
    if record.request_id.is_none() {
        record.request_id = envelope.request_id.clone();
    }
}

fn log_worker_event_with_scope(
    app: &AppHandle,
    command: &str,
    envelope: &mut WorkerEnvelope,
    operation_id: Option<&str>,
    fallback_task_id: Option<&str>,
) {
    if envelope
        .payload
        .get("logRecord")
        .and_then(|record| record.get("schemaVersion"))
        .and_then(Value::as_u64)
        == Some(1)
    {
        return;
    }
    if envelope.event_type == "env_info" {
        session_log::record_torch_diagnostics(app, &envelope.payload);
    }
    if is_log_envelope(envelope) {
        let mut record = LogRecord::from_payload(&envelope.payload).unwrap_or_else(|| {
            LogRecord::new(
                "worker",
                envelope.payload.get("level").and_then(Value::as_str),
                "worker",
                "worker.log",
                envelope
                    .payload
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            )
        });
        bind_log_envelope_scope(&mut record, envelope);
        record
            .context
            .entry("command".to_string())
            .or_insert_with(|| command.into());
        bind_operation_scope(&mut record, operation_id, fallback_task_id);
        let record = session_log::append_record(app, record);
        if let Some(payload) = envelope.payload.as_object_mut() {
            payload.insert("logRecord".into(), serde_json::json!(record));
        }
        return;
    }
    let execution = envelope
        .payload
        .get("event")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let level = if envelope.event_type == "error" || envelope.event_type.ends_with("_failed") {
        "ERROR"
    } else if envelope.event_type == "runtime_install_finished"
        && envelope.payload.pointer("/activationValidation/status").and_then(Value::as_str) == Some("failed") {
        "WARN"
    } else if envelope.event_type == "operation_result"
        && envelope.payload.pointer("/outputs/report/value/failed").and_then(Value::as_array).is_some_and(|items| !items.is_empty()) {
        "WARN"
    } else if envelope.event_type == "workflow_execution" && !execution.ends_with("progress") {
        // The terminal error event owns the exception; node lifecycle is context.
        "INFO"
    } else if is_noisy_worker_event(&envelope.event_type) {
        "DEBUG"
    } else if is_significant_worker_event(&envelope.event_type) {
        "INFO"
    } else {
        "DEBUG"
    };
    let mut record = record_worker_event(command, envelope, level);
    bind_operation_scope(&mut record, operation_id, fallback_task_id);
    if is_noisy_worker_event(&envelope.event_type) || execution.ends_with("progress") {
        if let Ok(mut samples) = PROGRESS_LOG_TIMES
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
        {
            let key = format!(
                "{command}:{}:{}",
                envelope.task_id.as_deref().or(fallback_task_id).or(operation_id).unwrap_or_default(),
                record.node_id.as_deref().unwrap_or_default()
            );
            let Some(skipped) = sample_progress_log(&mut samples, key, Instant::now()) else {
                return;
            };
            if skipped > 0 {
                record
                    .context
                    .insert("progressUpdatesSkipped".into(), skipped.into());
            }
        }
    }
    let record = session_log::append_record(app, record);
    if let Some(payload) = envelope.payload.as_object_mut() {
        payload.insert("logRecord".into(), serde_json::json!(record));
    }
}

fn sample_progress_log(
    samples: &mut HashMap<String, (Instant, u64)>,
    key: String,
    now: Instant,
) -> Option<u64> {
    if let Some((last, skipped)) = samples.get_mut(&key) {
        if now.saturating_duration_since(*last) < Duration::from_secs(1) {
            *skipped = skipped.saturating_add(1);
            return None;
        }
        let dropped = *skipped;
        *last = now;
        *skipped = 0;
        return Some(dropped);
    }
    // Keep diagnostic sampling bounded across many short-lived tasks.
    if samples.len() >= 256 {
        samples.clear();
    }
    samples.insert(key, (now, 0));
    Some(0)
}

fn record_worker_event(command: &str, envelope: &WorkerEnvelope, level: &str) -> LogRecord {
    let payload = &envelope.payload;
    let mut record = LogRecord::new(
        "worker",
        Some(level),
        "worker",
        &envelope.event_type,
        payload
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or(&envelope.event_type),
    );
    record.task_id = envelope.task_id.clone();
    record.request_id = envelope.request_id.clone();
    record.node_id = payload
        .get("nodeId")
        .and_then(Value::as_str)
        .map(str::to_string);
    record.job_id = payload
        .get("jobId")
        .and_then(Value::as_str)
        .map(str::to_string);
    record.detail = payload
        .get("detail")
        .and_then(Value::as_str)
        .map(str::to_string);
    record.context.insert("command".into(), command.into());
    for key in [
        "code", "stage", "phase", "logPath", "operation", "action", "event", "version",
        "nodeType", "nodeIndex", "nodeCount", "nodeProgress", "overallFraction", "errorType",
        "audioIndex", "audioCount", "progress", "done", "unit",
        "completed", "total", "succeeded", "backend", "source", "model", "format", "outputFormat",
    ] {
        if let Some(value) = payload.get(key).filter(|value| !value.is_null()) {
            if value.is_string() || value.is_boolean() || value.is_number() {
                record.context.insert(key.into(), value.clone());
            }
        }
    }
    if let Some(validation) = payload.get("activationValidation").filter(|value| value.is_object()) {
        record.context.insert("activationValidation".into(), crate::diagnostic_report::summarize_activation_validation(validation));
    }
    if let Some(diagnostics) = payload.get("runtimeDiagnostics").filter(|value| value.is_object()) {
        record.context.insert("runtimeDiagnostics".into(), crate::diagnostic_report::summarize_runtime_diagnostics(diagnostics));
    }
    let result = if envelope.event_type == "operation_result" {
        payload.pointer("/outputs/report/value").unwrap_or(payload)
    } else { payload };
    if let Some(succeeded) = result.get("succeeded").and_then(Value::as_u64) {
        record.context.insert("succeeded".into(), succeeded.into());
    }
    for (key, count_key) in [("failed", "failedCount"), ("skipped", "skippedCount"),
        ("warnings", "warningCount"), ("outputs", "outputCount"), ("items", "resultCount")] {
        if let Some(items) = result.get(key).and_then(Value::as_array) {
            record.context.insert(count_key.into(), items.len().into());
        }
    }
    record
}

fn is_significant_worker_event(event_type: &str) -> bool {
    ["started", "finished", "done", "failed", "cancelled"]
        .iter()
        .any(|suffix| event_type.ends_with(suffix))
        || matches!(event_type, "task_start" | "operation_result" | "editor_mix_exported")
}

fn worker_lifecycle_level(command: &str) -> &'static str {
    if matches!(
        command,
        "infer"
            | "separate"
            | "separate_batch"
            | "infer_workflow"
            | "infer_workflow_batch"
            | "run_operation"
            | "export_editor_mix"
            | "install_runtime"
            | "update_runtime_core"
            | "download_model"
    ) {
        "INFO"
    } else {
        "DEBUG"
    }
}

fn is_noisy_worker_event(event_type: &str) -> bool {
    let lower = event_type.to_ascii_lowercase();
    lower.contains("progress") || lower.contains("chunk") || lower.contains("heartbeat")
}

fn log_worker_parse_error(
    app: &AppHandle,
    command: &str,
    task_id: Option<&str>,
    operation_id: &str,
    err: &serde_json::Error,
    line_bytes: usize,
) -> LogRecord {
    // Serde's data errors can quote the offending value. Keep only the error
    // class and position, not stdout contents, in both the IPC error and log.
    let mut record = LogRecord::new(
        "studio",
        Some("error"),
        "studio.worker",
        "worker.invalid_stdout",
        &worker_parse_error_message(err),
    );
    record.task_id = task_id.map(str::to_string);
    record.context.insert("command".into(), command.into());
    record.context.insert("operationId".into(), operation_id.into());
    record.context.insert("lineBytes".into(), line_bytes.into());
    session_log::append_record(app, record)
}

fn worker_parse_error_message(err: &serde_json::Error) -> String {
    format!(
        "Invalid worker event: {:?} at line {}, column {}",
        err.classify(), err.line(), err.column()
    )
}

fn is_background_terminal_event(command: &str, event_type: &str) -> bool {
    match command {
        "delete_model" => matches!(
            event_type,
            "error" | "model_delete_done" | "model_delete_failed"
        ),
        "cleanup_model_residual_files" => matches!(
            event_type,
            "error" | "model_residual_cleanup_done" | "model_residual_cleanup_failed"
        ),
        "download_model" => matches!(event_type, "error" | "download_done" | "task_cancelled"),
        "install_runtime" => matches!(
            event_type,
            "error" | "runtime_install_finished" | "task_cancelled"
        ),
        "rollback_runtime" => matches!(event_type, "error" | "runtime_rollback_finished" | "task_cancelled"),
        "runtime_gpu_probe" => matches!(event_type, "error" | "runtime_gpu_probe_finished" | "task_cancelled"),
        "install_external_runtime" => matches!(event_type, "error" | "external_runtime_installed" | "task_cancelled"),
        "update_runtime_core" => matches!(
            event_type,
            "error"
                | "runtime_core_update_finished"
                | "runtime_core_update_plan"
                | "task_cancelled"
        ),
        "manage_optional_package" => {
            matches!(
                event_type,
                "error" | "optional_package_status" | "task_cancelled"
            )
        }
        "manage_plugin" => {
            matches!(event_type, "error" | "plugin_manage_result" | "task_cancelled")
        }
        "import_custom_model" => matches!(
            event_type,
            "error" | "custom_model_import_finished" | "task_cancelled"
        ),
        "infer" | "infer_workflow" => {
            matches!(event_type, "error" | "task_done" | "task_cancelled")
        }
        "run_operation" => {
            matches!(event_type, "error" | "operation_result" | "task_cancelled")
        }
        "list_nodes" => matches!(event_type, "error" | "nodes_list"),
        "export_editor_mix" => {
            matches!(
                event_type,
                "error" | "editor_mix_exported" | "task_cancelled"
            )
        }
        _ => matches!(event_type, "error"),
    }
}

fn mark_task_terminal(app: &AppHandle, task_id: &str) {
    if let Ok(mut terminal) = app.state::<AppState>().terminal_tasks.lock() {
        terminal.insert(task_id.to_string());
    }
}

pub(crate) fn editor_export_task_token(task_id: &str) -> String {
    let token = task_id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_') {
                character
            } else {
                '_'
            }
        })
        .take(96)
        .collect::<String>();
    if token.is_empty() {
        "sync".to_string()
    } else {
        token
    }
}

pub(crate) fn cleanup_editor_export_temp_files(directory: &Path, task_id: &str) {
    let safe_task_id = editor_export_task_token(task_id);
    let prefix = format!(".pymss-export-{}-", &safe_task_id);
    let cancel_name = format!(".pymss-export-{safe_task_id}.cancel");
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let matches_task = path
            .file_name()
            .and_then(|value| value.to_str())
            .is_some_and(|name| {
                (name.starts_with(&prefix) && name.ends_with(".part")) || name == cancel_name
            });
        if matches_task {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn read_lossy_lines<R: Read>(reader: R, mut on_line: impl FnMut(String)) {
    let mut reader = BufReader::new(reader);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => break,
            Ok(_) => {
                while matches!(buf.last(), Some(b'\n' | b'\r')) {
                    buf.pop();
                }
                on_line(String::from_utf8_lossy(&buf).into_owned());
            }
            Err(_) => break,
        }
    }
}

fn emit_worker_stdout(app: &AppHandle, line: String) {
    let _ = app.emit(
        "pymss://worker-event",
        serde_json::json!({
            "type": "worker_stdout",
            "payload": { "message": line }
        }),
    );
}

fn worker_stdout_diagnostic(command: &str, operation_id: &str, line: &str) -> LogRecord {
    let mut record = LogRecord::new("third_party", None, "stdout", "process.stdout", line);
    record.context.insert("command".into(), command.into());
    record.context.insert("operationId".into(), operation_id.into());
    record
}

fn is_rocm_offload_arch_diagnostic(line: &str) -> bool {
    let message = line.trim();
    message.starts_with("Fatal error in launcher: Unable to create process using")
        || message.contains("offload-arch failed with return code")
        || message == "[stderr]"
        || message.starts_with("[rocm_sdk] offload-arch")
}

pub fn run_worker_once(app: &AppHandle, command: &str) -> AppResult<Value> {
    run_worker_with_payload(app, command, None)
}

pub fn run_worker_with_payload(
    app: &AppHandle,
    command: &str,
    payload: Option<Value>,
) -> AppResult<Value> {
    let operation_id = session_log::record_operation_request(app, command, payload.as_ref().unwrap_or(&Value::Null), None);
    let result = run_worker_with_payload_inner(app, command, payload, &operation_id);
    match &result {
        Ok(value) => session_log::record_environment_probe(command, value),
        Err(error) => session_log::record_operation_failure(app, command, &operation_id, &error.to_string()),
    }
    result
}

fn run_worker_with_payload_inner(
    app: &AppHandle,
    command: &str,
    payload: Option<Value>,
    operation_id: &str,
) -> AppResult<Value> {
    let _application_access = acquire_application_operation()?;
    let _runtime_access = acquire_worker_runtime_access(app, command, payload.as_ref().unwrap_or(&Value::Null))?;
    let release_event = _runtime_access.as_ref().and_then(|_| runtime_release_event(command, payload.as_ref().unwrap_or(&Value::Null)));
    let exclusive_query = recovery_query(command) && _runtime_access.as_ref().is_some_and(|lease| lease.updating);
    let mut result = execute_worker_with_payload(app, command, payload, operation_id, command != "recover_runtime" && !exclusive_query);
    if command == "recover_runtime" {
        if result.as_ref().is_ok_and(|payload| payload.get("recovered").and_then(Value::as_bool) != Some(true)) {
            result = Err(AppError::Worker("RUNTIME_RECOVERY_FAILED: Runtime recovery did not confirm completion".into()));
        }
        if let Err(error) = &result {
            if let Ok(mut access) = RUNTIME_ACCESS.lock() {
                access.recovery_required = true;
                access.process_exit_unconfirmed |= error.to_string().contains("RUNTIME_PROCESS_EXIT_UNCONFIRMED");
            }
        }
    }
    if result.is_ok() && _runtime_access.as_ref().is_some_and(|lease| lease.updating)
        && (command == "recover_runtime" || recovery_query(command)) && !has_pending_runtime_transaction(app)?
    {
        if let Ok(mut access) = RUNTIME_ACCESS.lock() { access.recovery_required = false; }
    }
    drop(_runtime_access);
    drop(_application_access);
    if let Some(event) = runtime_idle_release_event(&RUNTIME_ACCESS, release_event) {
        let _ = app.emit("pymss://worker-event", event);
    }
    if command == "recover_runtime" {
        if let Ok(payload) = &result {
            let _ = app.emit("pymss://worker-event", serde_json::json!({"type": "runtime_recovered", "payload": payload}));
        }
    }
    result
}

// The caller owns both application and runtime leases, including recovery after a killed worker.
fn execute_worker_with_payload(
    app: &AppHandle, command: &str, payload: Option<Value>, operation_id: &str, emit_events: bool,
) -> AppResult<Value> {
    let scratch = worker_scratch(command, payload.as_ref().unwrap_or(&Value::Null))?;
    let payload_file = match payload {
        Some(value) => Some(make_payload_file(command, None, value)?),
        None => None,
    };
    let mut cmd = match build_worker_command(app, command, payload_file.as_ref(), None, operation_id) {
        Ok(command) => command,
        Err(error) => {
            if let Some(path) = payload_file.as_ref() {
                let _ = std::fs::remove_file(path);
            }
            return Err(error);
        }
    };
    if let Some(scratch) = &scratch { cmd.env("PYMSS_SCRATCH_DIR", scratch.path()); }
    let timeout = query_timeout(command);
    let started_at = std::time::Instant::now();
    session_log::append(
        app,
        "DEBUG",
        "worker.spawn",
        vec![("command", command.to_string())],
    );
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let launched = match timeout {
        Some(timeout) => process_tree::QueryDeadline::spawn(&mut cmd, timeout)
            .map(|deadline| (deadline.child(), Some(deadline))),
        None => cmd.spawn().map(|child| (Arc::new(Mutex::new(child)), None)),
    };
    let (child, deadline) = match launched {
        Ok(process) => process,
        Err(error) => {
            if let Some(path) = payload_file.as_ref() {
                let _ = std::fs::remove_file(path);
            }
            return Err(error.into());
        }
    };

    let (stdout, stderr) = {
        let mut process = child.lock()
            .map_err(|_| AppError::Worker("worker process lock poisoned".into()))?;
        let stdout = process.stdout.take()
            .ok_or_else(|| AppError::Worker("missing worker stdout".into()))?;
        (stdout, process.stderr.take())
    };
    let stderr_app = app.clone();
    let stderr_operation_id = operation_id.to_string();
    let stderr_command = command.to_string();
    let stderr_lines: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let stderr_lines_for_thread = Arc::clone(&stderr_lines);
    let stderr_fault = Arc::new(AtomicI32::new(0));
    let stderr_fault_for_thread = Arc::clone(&stderr_fault);
    let stderr_handle = stderr.map(|stderr| {
        std::thread::spawn(move || {
            read_lossy_lines(stderr, |line| {
                if forward_python_terminal_log(&stderr_app, &line) {
                    return;
                }
                if let Some(status) = native_fault_status(&line) {
                    stderr_fault_for_thread.store(status, Ordering::Release);
                }
                if let Ok(mut lines) = stderr_lines_for_thread.lock() {
                    lines.push(line.clone());
                    if lines.len() > 20 {
                        lines.remove(0);
                    }
                }
                emit_worker_stderr(&stderr_app, line, &stderr_command, &stderr_operation_id);
            });
        })
    });
    let mut last_payload = Value::Null;
    let mut worker_error: Option<AppError> = None;
    read_lossy_lines(stdout, |line| {
        if line.trim().is_empty() || worker_error.is_some() {
            return;
        }
        match serde_json::from_str::<WorkerEnvelope>(&line) {
            Ok(mut envelope) => {
                let is_log = is_log_envelope(&envelope);
                if !is_log {
                    last_payload = envelope.payload.clone();
                }
                log_worker_event_with_scope(app, command, &mut envelope, Some(operation_id), None);
                // Environment probes return through IPC or a correlated background event.
                // An untagged broadcast would bypass the caller's request ordering.
                if emit_events && (!matches!(command, "env_info" | "discover_external_runtimes") || is_log) {
                    let _ = app.emit("pymss://worker-event", &envelope);
                }
                if envelope.event_type == "error" {
                    worker_error = Some(AppError::Worker(
                        envelope
                            .payload
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("worker error")
                            .to_string(),
                    ));
                }
            }
            Err(err) => {
                if is_rocm_offload_arch_diagnostic(&line) {
                    let record = session_log::append_record(
                        app, worker_stdout_diagnostic(command, operation_id, &line),
                    );
                    emit_worker_stdout(app, record.message);
                } else {
                    let record =
                        log_worker_parse_error(app, command, None, operation_id, &err, line.len());
                    worker_error = Some(AppError::Worker(record.message));
                }
            }
        }
    });
    let status = if deadline.is_some() {
        loop {
            let status = child
                .lock()
                .map_err(|_| AppError::Worker("worker process lock poisoned".into()))?
                .try_wait()?;
            if let Some(status) = status {
                break status;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    } else {
        child
            .lock()
            .map_err(|_| AppError::Worker("worker process lock poisoned".into()))?
            .wait()?
    };
    let timeout_completion = match deadline {
        Some(deadline) if command == "recover_runtime" => deadline.finish_confirmed().map_err(|error| AppError::Worker(format!(
            "RUNTIME_PROCESS_EXIT_UNCONFIRMED: Recovery worker descendants could not be stopped: {error}"
        ))),
        Some(deadline) => Ok(deadline.finish()),
        None => Ok(false),
    };
    session_log::append(
        app,
        if status.success() {
            worker_lifecycle_level(command)
        } else {
            "INFO"
        },
        "worker.exit",
        vec![
            ("command", command.to_string()),
            ("status", status.to_string()),
            ("operationId", operation_id.to_string()),
            ("durationMs", started_at.elapsed().as_millis().to_string()),
        ],
    );
    if let Some(handle) = stderr_handle {
        let _ = handle.join();
    }
    if let Some(path) = payload_file.as_ref() {
        let _ = std::fs::remove_file(path);
    }
    let timed_out = timeout_completion?;
    if timed_out {
        return Err(AppError::Worker(format!(
            "WORKER_QUERY_TIMEOUT: {command} exceeded its {} second time limit. Check runtime diagnostics and retry.",
            timeout.unwrap().as_secs(),
        )));
    }
    if let Some(err) = worker_error {
        return Err(err);
    }
    if !status.success() {
        let fault = stderr_fault.load(Ordering::Acquire);
        if let Some(message) = native_worker_failure(status.code(), (fault != 0).then_some(fault))
            .or_else(|| native_signal_failure(&status))
        {
            return Err(AppError::Worker(format!(
                "WORKER_NATIVE_CRASH: {message}. Export diagnostics and check system application error events for the faulting module."
            )));
        }
        let detail = stderr_lines
            .lock()
            .ok()
            .map(|lines| lines.join("\n"))
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| status.to_string());
        return Err(AppError::Worker(format!("worker exited with {detail}")));
    }
    Ok(last_payload)
}

pub fn spawn_worker_background(
    app: AppHandle,
    state: State<'_, AppState>,
    command: &str,
    task_id: String,
    payload: Value,
) -> AppResult<()> {
    let operation_id = session_log::record_operation_request(&app, command, &payload, Some(&task_id));
    let log_app = app.clone();
    let result = spawn_worker_background_inner(app, state, command, task_id, payload, operation_id.clone());
    if let Err(error) = &result {
        session_log::record_operation_failure(&log_app, command, &operation_id, &error.to_string());
    }
    result
}

#[path = "warm_infer.rs"]
mod warm_infer;

fn registered_task_ids(task_id: &str, payload: &Value) -> (Vec<String>, HashSet<String>) {
    let mut members = HashSet::from([task_id.to_owned()]);
    let mut ids = vec![task_id.to_owned()];
    if let Some(tasks) = payload.get("tasks").and_then(Value::as_array) {
        for id in tasks.iter().filter_map(|item| item.get("taskId").and_then(Value::as_str)) {
            if members.insert(id.to_owned()) {
                ids.push(id.to_owned());
            }
        }
    }
    (ids, members)
}

fn spawn_worker_background_inner(
    app: AppHandle,
    state: State<'_, AppState>,
    command: &str,
    task_id: String,
    mut payload: Value,
    operation_id: String,
) -> AppResult<()> {
    if matches!(command, "infer" | "infer_workflow") {
        return warm_infer::spawn_background(app, state, command, task_id, payload, operation_id);
    }
    let mut application_access = Some(acquire_application_operation()?);
    let mut runtime_access = acquire_worker_runtime_access(&app, command, &payload)?;
    let release_event = runtime_access.as_ref().and_then(|_| runtime_release_event(command, &payload));
    let (registered_task_ids, members) = registered_task_ids(&task_id, &payload);
    {
        let tasks = state
            .tasks
            .lock()
            .map_err(|_| AppError::Worker("task registry lock poisoned".into()))?;
        if let Some(existing) = registered_task_ids
            .iter()
            .find(|id| tasks.contains_key(*id))
        {
            return Err(AppError::Worker(format!(
                "task already exists: {}",
                existing
            )));
        }
    }

    let command_name = command.to_string();
    let needs_transaction_recovery = runtime_transaction_recovery_required(command, &payload);
    let scratch = worker_scratch(command, &payload)?;
    let mut audio_scope = if command == "run_operation" {
        let directory = operation_output_directory(&payload, &default_output_dir(&app)?)?;
        payload.as_object_mut()
            .ok_or_else(|| AppError::Worker("invalid operation request".into()))?
            .insert("outputDir".into(), Value::String(directory.to_string_lossy().into_owned()));
        Some(audio_output::AudioOutputScope::create(
            &storage::temp_dir(&app)?.join("audio-output-cleanup"), directory,
        )?)
    } else { None };
    let editor_export_directory = (command == "export_editor_mix")
        .then(|| {
            payload
                .get("exportDir")
                .and_then(Value::as_str)
                .map(PathBuf::from)
        })
        .flatten();
    let payload_file = make_payload_file(command, Some(&task_id), payload)?;
    let mut cmd = match build_worker_command(&app, command, Some(&payload_file), Some(&task_id), &operation_id) {
        Ok(command) => command,
        Err(error) => {
            let _ = std::fs::remove_file(&payload_file);
            return Err(error);
        }
    };
    if let Some(scope) = &audio_scope { scope.configure(&mut cmd); }
    if let Some(scratch) = &scratch { cmd.env("PYMSS_SCRATCH_DIR", scratch.path()); }
    #[cfg(unix)]
    process_tree::configure_worker(&mut cmd);
    let started_at = std::time::Instant::now();
    session_log::append(
        &app,
        "DEBUG",
        "worker.spawn",
        vec![
            ("command", command.to_string()),
            ("taskId", task_id.clone()),
        ],
    );
    // Reserve both registries before spawning so no registration error can release the
    // maintenance lease while an untracked worker is already changing the environment.
    let mut task_registry = state.tasks.lock().map_err(|_| {
        let _ = std::fs::remove_file(&payload_file);
        AppError::Worker("task registry lock poisoned".into())
    })?;
    let mut background_registry = BACKGROUND_TASKS.get_or_init(|| Mutex::new(HashMap::new())).lock().map_err(|_| {
        let _ = std::fs::remove_file(&payload_file);
        AppError::Worker("background command registry lock poisoned".into())
    })?;
    if let Some(id) = registered_task_ids.iter().find(|id| task_registry.contains_key(*id) || background_registry.contains_key(*id)) {
        let _ = std::fs::remove_file(&payload_file);
        return Err(AppError::Worker(format!("task already exists: {id}")));
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let launched = if supervised_runtime_command(command) {
        process_tree::RuntimeProcessTree::spawn(&mut cmd).map(|(child, tree)| (child, Some(tree)))
    } else {
        cmd.spawn().map(|child| (child, None))
    };
    let (mut child, runtime_tree) = match launched {
        Ok(process) => process,
        Err(error) => {
            let _ = std::fs::remove_file(&payload_file);
            return Err(error.into());
        }
    };
    if let Some(scope) = &mut audio_scope {
        if let Err(error) = scope.attach(child.id()) {
            let _ = terminate_worker(&mut child);
            let _ = std::fs::remove_file(&payload_file);
            return Err(error.into());
        }
    }
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Worker("missing worker stdout".into()))?;
    let stderr = child.stderr.take();
    let stderr_app = app.clone();
    let stderr_task_ids = registered_task_ids.clone();
    let stderr_fault = Arc::new(AtomicI32::new(0));
    let stderr_fault_for_thread = Arc::clone(&stderr_fault);
    let (stderr_done, stderr_drained) = std::sync::mpsc::channel();
    let stderr_handle = stderr.map(|stderr| {
        std::thread::spawn(move || {
            read_lossy_lines(stderr, |line| {
                if forward_python_terminal_log(&stderr_app, &line) {
                    return;
                }
                if let Some(status) = native_fault_status(&line) {
                    stderr_fault_for_thread.store(status, Ordering::Release);
                }
                emit_batch_stderr(&stderr_app, &stderr_task_ids, line);
            });
            let _ = stderr_done.send(());
        })
    });
    let shared_child = Arc::new(Mutex::new(child));
    let maintenance_completion = supervised_runtime_command(command)
        .then(|| Arc::new(RuntimeMaintenanceCompletion::default()));
    let terminal_state = Arc::new(BackgroundTerminalState::default());
    let task = Arc::new(BackgroundTask {
        command: command_name.clone(), runtime_tree: runtime_tree.clone(), completion: maintenance_completion.clone(),
        inference_launch: None, cancel_request: None, terminal_state: Arc::clone(&terminal_state),
    });
    for id in &registered_task_ids {
        background_registry.insert(id.clone(), task.clone());
        task_registry.insert(id.clone(), shared_child.clone());
    }
    drop(background_registry);
    drop(task_registry);
    std::thread::spawn(move || {
        let mut terminal_task_ids: HashSet<String> = HashSet::new();
        let mut core_terminal_events = Vec::new();
        let mut core_terminal_error = None;
        let mut last_stage = None;
        read_lossy_lines(stdout, |line| {
            if line.trim().is_empty() {
                return;
            }
            match serde_json::from_str::<WorkerEnvelope>(&line) {
                Ok(mut envelope) => {
                    if let Some(stage) = worker_stage(&envelope, &task_id) { last_stage = Some(stage); }
                    if envelope.event_type == "error" {
                        log_worker_event_with_scope(&app, &command_name, &mut envelope, Some(&operation_id), Some(&task_id));
                    }
                    if is_background_terminal_event(&command_name, envelope.event_type.as_str()) {
                        if let Some(envelope_task_id) = envelope.task_id.as_deref() {
                            if members.contains(envelope_task_id) {
                                terminal_task_ids.insert(envelope_task_id.to_string());
                                if mark_terminal_before_exit(&command_name) {
                                    terminal_state.mark_terminal(envelope_task_id);
                                    mark_task_terminal(&app, envelope_task_id);
                                }
                            }
                        } else if envelope.event_type == "error" {
                            if let Some(request_id) = envelope.request_id.as_deref().filter(|id| {
                                members.contains(*id)
                            }) {
                                terminal_task_ids.insert(request_id.to_string());
                                if mark_terminal_before_exit(&command_name) {
                                    terminal_state.mark_terminal(request_id);
                                    mark_task_terminal(&app, request_id);
                                }
                            } else {
                                let payload = existing_task_error_payload(&envelope);
                                if deferred_terminal_command(&command_name) {
                                    core_terminal_error = Some(payload);
                                } else {
                                    broadcast_existing_task_error(&app, &registered_task_ids, payload);
                                }
                                terminal_task_ids.extend(registered_task_ids.iter().cloned());
                                for registered_task_id in &registered_task_ids {
                                    if mark_terminal_before_exit(&command_name) {
                                        terminal_state.mark_terminal(registered_task_id);
                                        mark_task_terminal(&app, registered_task_id);
                                    }
                                }
                            }
                        } else {
                            terminal_task_ids.insert(task_id.clone());
                            if mark_terminal_before_exit(&command_name) {
                                terminal_state.mark_terminal(&task_id);
                                mark_task_terminal(&app, &task_id);
                            }
                        }
                    }
                    if deferred_terminal_command(&command_name)
                        && is_background_terminal_event(&command_name, envelope.event_type.as_str())
                    {
                        core_terminal_events.push(envelope);
                        return;
                    }
                    log_worker_event_with_scope(&app, &command_name, &mut envelope, Some(&operation_id), Some(&task_id));
                    let _ = app.emit("pymss://worker-event", &envelope);
                }
                Err(err) => {
                    if is_rocm_offload_arch_diagnostic(&line) {
                        emit_batch_stderr(&app, &registered_task_ids, line.clone());
                    } else {
                        let record = log_worker_parse_error(
                            &app,
                            &command_name,
                            Some(&task_id),
                            &operation_id,
                            &err,
                            line.len(),
                        );
                        let payload = serde_json::json!({ "message": record.message, "logRecord": record });
                        if command_name == "runtime_gpu_probe" {
                            core_terminal_error = Some(payload);
                        } else {
                            broadcast_existing_task_error(&app, &registered_task_ids, payload);
                        }
                        terminal_task_ids.extend(registered_task_ids.iter().cloned());
                    }
                }
            }
        });
        terminal_state.mark_finished();
        let exit_status = if supervised_runtime_command(&command_name) {
            // EOF can precede process exit. Keep the child mutex available to cancellation.
            wait_runtime_worker(&shared_child)
        } else if let Ok(mut child) = shared_child.lock() {
            child.wait().ok()
        } else {
            None
        };
        if let Some(directory) = editor_export_directory.as_deref() {
            cleanup_editor_export_temp_files(directory, &task_id);
        }
        if let Some(mut scope) = audio_scope.take() {
            // Dropping here also handles a failed wait while both leases are held.
            if exit_status.is_some() { scope.finish(); }
        }
        let mut recovery_error = None;
        let mut recovery_payload = None;
        let mut scratch_cleanup_allowed = true;
        if supervised_runtime_command(&command_name) {
            for id in &registered_task_ids { mark_task_terminal(&app, id); }
            let stopped = if exit_status.is_none() {
                Err(AppError::Worker("RUNTIME_PROCESS_EXIT_UNCONFIRMED: Runtime worker exit could not be confirmed".into()))
            } else {
                runtime_tree.as_ref().ok_or_else(|| AppError::Worker("Runtime process tree was not registered".into()))
                    .and_then(|tree| tree.stop_and_confirm().map_err(AppError::from))
            };
            let process_exit_unconfirmed = stopped.is_err();
            scratch_cleanup_allowed = !process_exit_unconfirmed;
            let recovered = stopped.and_then(|_| {
                if !needs_transaction_recovery { return Ok(None); }
                execute_worker_with_payload(
                    &app, "recover_runtime", Some(serde_json::json!({"taskId": task_id})), &operation_id, false,
                ).and_then(|payload| {
                    if payload.get("recovered").and_then(Value::as_bool) == Some(true) { Ok(Some(payload)) }
                    else { Err(AppError::Worker("Runtime recovery did not confirm a usable environment".into())) }
                })
            });
            match recovered {
                Ok(payload) => { recovery_payload = payload; }
                Err(error) => {
                    recovery_error = Some(if transactional_runtime_command(&command_name) || needs_transaction_recovery {
                        format!("RUNTIME_RECOVERY_FAILED: {error}")
                    } else {
                        format!("RUNTIME_PROCESS_EXIT_UNCONFIRMED: Runtime descendants could not be stopped: {error}")
                    });
                    core_terminal_events.clear();
                    core_terminal_error = None;
                    terminal_task_ids.extend(registered_task_ids.iter().cloned());
                }
            }
            if let Ok(mut access) = RUNTIME_ACCESS.lock() {
                access.complete_supervision(transactional_runtime_command(&command_name) || needs_transaction_recovery,
                                            recovery_error.as_deref(), process_exit_unconfirmed);
            }
        }
        // Keep private scratch until every descendant has stopped. An unconfirmed
        // process tree retains its files for recovery instead of racing cleanup.
        if scratch_cleanup_allowed { drop(scratch); }
        else if let Some(scratch) = scratch { let _ = scratch.keep(); }
        if let Some(completion) = &maintenance_completion {
            let outcome = recovery_error.clone().map_or(Ok(()), Err);
            if let Err(message) = completion.complete_after_release(runtime_access.take(), application_access.take(), outcome) {
                recovery_error = Some(message);
                core_terminal_events.clear();
                core_terminal_error = None;
                terminal_task_ids.extend(registered_task_ids.iter().cloned());
            }
        } else {
            drop(runtime_access.take());
            drop(application_access.take());
        }
        if let Some(event) = runtime_idle_release_event(&RUNTIME_ACCESS, release_event) {
            let _ = app.emit("pymss://worker-event", event);
        }
        // Retain the consumed IDs for notification: draining them once for logging
        // and again for emission loses the plugin supervisor's cancellation ACK.
        let mut cancelled_task_ids = take_cancelled_tasks(
            &app.state::<AppState>().cancelled_tasks, &registered_task_ids,
        );
        let was_cancelled = !cancelled_task_ids.is_empty();
        for id in &cancelled_task_ids {
            terminal_task_ids.insert(id.clone());
        }
        if let Some(message) = &recovery_error {
            broadcast_existing_task_error(&app, &registered_task_ids, serde_json::json!({
                "message": message, "logRecord": null
            }));
        } else if let Some(payload) = recovery_payload {
            let _ = app.emit("pymss://worker-event", serde_json::json!({
                "type": "runtime_recovered", "taskId": task_id, "payload": payload,
            }));
        }
        // Finish Python cleanup before the terminal event starts the UI's environment refresh.
        if was_cancelled {
            core_terminal_error = None;
            core_terminal_events.clear();
        }
        // A report is only final after the worker has exited successfully. Native crashes
        // after report serialization must still be surfaced as process failures.
        if command_name == "runtime_gpu_probe" && !exit_status.as_ref().is_some_and(|status| status.success())
            && !was_cancelled && recovery_error.is_none()
        {
            core_terminal_events.retain(|envelope| envelope.event_type == "error");
            if core_terminal_error.is_none() && core_terminal_events.is_empty() {
                for id in &registered_task_ids { terminal_task_ids.remove(id); }
            }
        }
        if command_name == "runtime_gpu_probe" && core_terminal_error.is_some() {
            core_terminal_events.clear();
        }
        if let Some(payload) = core_terminal_error {
            broadcast_existing_task_error(&app, &registered_task_ids, payload);
        }
        for mut envelope in core_terminal_events {
            log_worker_event_with_scope(&app, &command_name, &mut envelope, Some(&operation_id), Some(&task_id));
            let _ = app.emit("pymss://worker-event", &envelope);
        }
        session_log::append(
            &app,
            match exit_status.as_ref() {
                _ if was_cancelled => "INFO",
                Some(status) if status.success() => worker_lifecycle_level(&command_name),
                _ => "INFO",
            },
            "worker.exit",
            vec![
                ("command", command_name.clone()),
                ("operationId", operation_id.clone()),
                ("taskId", task_id.clone()),
                ("cancelled", was_cancelled.to_string()),
                (
                    "status",
                    exit_status
                        .as_ref()
                        .map(|status| status.to_string())
                        .unwrap_or_else(|| "missing".to_string()),
                ),
                ("durationMs", started_at.elapsed().as_millis().to_string()),
            ],
        );
        cancelled_task_ids.extend(take_cancelled_tasks(
            &app.state::<AppState>().cancelled_tasks, &registered_task_ids,
        ));
        for registered_task_id in cancelled_task_ids {
            terminal_task_ids.insert(registered_task_id.clone());
            if deferred_terminal_command(&command_name) && recovery_error.is_none() {
                let _ = app.emit("pymss://worker-event", serde_json::json!({
                    "type": "task_cancelled", "taskId": registered_task_id,
                    "payload": { "message": "Cancelled" }
                }));
            }
        }
        // A descendant can retain stderr after the Worker exits. Bound this
        // drain so its inherited pipe cannot hide the task's failure event.
        if exit_status.as_ref().is_some_and(|status| !status.success()) {
            let _ = stderr_drained.recv_timeout(Duration::from_secs(1));
        }
        let missing_terminal_task_ids = registered_task_ids
            .iter()
            .filter(|task_id| !terminal_task_ids.contains(*task_id))
            .cloned()
            .collect::<Vec<_>>();
        if !missing_terminal_task_ids.is_empty() {
            match exit_status {
                Some(status) if !status.success() => {
                    let fault = stderr_fault.load(Ordering::Acquire);
                    if let Some(message) = native_worker_failure(status.code(), (fault != 0).then_some(fault))
                        .or_else(|| native_signal_failure(&status))
                    {
                        let mut details = serde_json::json!({ "exitStatus": status.to_string(), "exitCode": status.code() });
                        if let Some((stage_task_id, stage)) = &last_stage {
                            details["lastStage"] = stage.clone().into();
                            details["lastStageTaskId"] = stage_task_id.clone().into();
                        }
                        emit_task_error_details_to_all(&app, &missing_terminal_task_ids, message, Some("WORKER_NATIVE_CRASH"), details);
                    } else {
                        emit_task_error_to_all(&app, &missing_terminal_task_ids, format!("worker exited with {status}"));
                    }
                }
                None => {
                    emit_task_error_to_all(
                        &app,
                        &missing_terminal_task_ids,
                        "worker exited unexpectedly".to_string(),
                    );
                }
                Some(status)
                    if status.success()
                        && requires_background_result(&command_name) =>
                {
                    emit_task_error_to_all(
                        &app,
                        &missing_terminal_task_ids,
                        "worker exited without a result".to_string(),
                    );
                }
                _ => {}
            }
        }
        if let Some(handle) = stderr_handle {
            let _ = handle.join();
        }
        let _ = std::fs::remove_file(payload_file);
        if let Some(registry) = BACKGROUND_TASKS.get() {
            if let Ok(mut registry) = registry.lock() {
                for id in &registered_task_ids { registry.remove(id); }
            }
        }
        let cleanup_state = app.state::<AppState>();
        if let Ok(mut tasks) = cleanup_state.tasks.lock() {
            for registered_task_id in &registered_task_ids {
                if tasks
                    .get(registered_task_id)
                    .map(|registered| Arc::ptr_eq(registered, &shared_child))
                    .unwrap_or(false)
                {
                    tasks.remove(registered_task_id);
                }
            }
        }
        if let Ok(mut terminal) = cleanup_state.terminal_tasks.lock() {
            for registered_task_id in &registered_task_ids {
                terminal.remove(registered_task_id);
            }
        };
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::is_background_terminal_event;
    use serde_json::json;
    use std::fs;
    use std::path::Path;

    #[test]
    fn invalid_worker_event_does_not_quote_the_offending_value() {
        let err = serde_json::from_str::<super::WorkerEnvelope>(r#""private-diagnostic-value""#)
            .unwrap_err();
        assert_eq!(
            super::worker_parse_error_message(&err),
            format!("Invalid worker event: Data at line {}, column {}", err.line(), err.column())
        );
    }

    #[cfg(unix)]
    #[test]
    fn crash_signals_are_reported_but_studio_terminations_are_not() {
        use std::os::unix::process::ExitStatusExt;
        use std::process::ExitStatus;
        let trap = super::native_signal_failure(&ExitStatus::from_raw(libc::SIGTRAP)).unwrap();
        assert!(trap.contains("SIGTRAP") && trap.contains(&format!("signal {}", libc::SIGTRAP)));
        assert!(super::native_signal_failure(&ExitStatus::from_raw(libc::SIGABRT)).unwrap().contains("SIGABRT"));
        for raw in [libc::SIGKILL, libc::SIGTERM, 0, 1 << 8] {
            assert!(super::native_signal_failure(&ExitStatus::from_raw(raw)).is_none());
        }
    }

    #[test]
    fn native_worker_exit_codes_preserve_status_without_guessing_the_driver() {
        let message = super::native_worker_failure(Some(0xC0000005_u32 as i32), None).unwrap();
        assert!(message.contains("0xC0000005"));
        assert!(message.contains("access violation"));
        assert!(!message.contains("AMD") && !message.contains("ROCm"));
        for code in [None, Some(0), Some(1), Some(-9)] {
            assert!(super::native_worker_failure(code, None).is_none());
        }
        assert!(super::native_worker_failure(Some(0xC000001D_u32 as i32), None).unwrap().contains("illegal instruction"));
        let fault = Some(0xC000001D_u32 as i32);
        assert!(super::native_worker_failure(Some(3), fault).unwrap().contains("0xC000001D"));
        for code in [None, Some(0), Some(1), Some(-9)] {
            assert!(super::native_worker_failure(code, fault).is_none());
        }
    }

    #[test]
    fn batch_registration_keeps_primary_and_first_seen_order_with_duplicate_ids() {
        let mut tasks = Vec::new();
        let mut expected = vec!["root".to_owned()];
        for index in (0..2048).rev() {
            let id = format!("task-{index}");
            tasks.push(json!({ "taskId": id }));
            tasks.push(json!({ "taskId": "root" }));
            tasks.push(json!({ "taskId": id }));
            expected.push(id);
        }
        let (ids, members) = super::registered_task_ids("root", &json!({ "tasks": tasks }));
        assert_eq!(ids, expected);
        assert_eq!(members.len(), ids.len());
        assert!(ids.iter().all(|id| members.contains(id)));
        assert!(!members.contains("foreign"));
    }

    #[test]
    fn batch_error_bounds_session_ids_and_keeps_task_diagnostics() {
        let ids = (0..2048).map(|i| format!("task-{i}")).collect::<Vec<_>>();
        let code = Some("WORKER_NATIVE_CRASH");
        let details = json!({ "exitCode": 3, "lastStageTaskId": ids[7], "lastStage": "separating" });
        let record = super::batch_error_record(&ids, "Crash", code, &details);
        assert!(record.task_id.is_none());
        assert_eq!(record.context["taskIds"], json!(&ids[..32]));
        assert_eq!(record.context["taskIdsOmitted"], 2016);
        let payload = super::task_error_payload(record, code, details);
        assert!(!payload.to_string().contains("taskIds"));
        assert_eq!(payload["message"], "Crash");
        assert_eq!(payload["code"], "WORKER_NATIVE_CRASH");
        assert_eq!(payload["logRecord"]["context"]["code"], payload["code"]);
        assert_eq!(payload["extra"]["lastStageTaskId"], ids[7]);
        assert_eq!(payload["extra"]["lastStage"], "separating");
        assert_eq!(payload["logRecord"]["context"]["exitCode"], 3);

        let record = super::batch_error_record(&ids[..1], "Failed", None, &json!(null));
        let single = super::task_error_payload(record, None, json!(null));
        assert_eq!(single["logRecord"]["taskId"], ids[0]);
        assert!(single.get("extra").is_none());
    }

    #[test]
    fn batch_existing_error_keeps_original_record_and_omits_ids_from_broadcast() {
        let ids = (0..2048).map(|i| format!("task-{i}")).collect::<Vec<_>>();
        let envelope: super::WorkerEnvelope = serde_json::from_value(json!({
            "type": "error", "payload": {
                "message": "Allocation failed", "code": "OOM", "detail": "Out of memory",
                "logRecord": { "id": "log-1", "detail": "Out of memory",
                    "context": { "taskIds": ids, "taskIdsOmitted": 5, "device": "cuda" } }
            }
        })).unwrap();
        let payload = super::existing_task_error_payload(&envelope);
        assert!(!payload.to_string().contains("taskIds"));
        assert_eq!(payload["message"], "Allocation failed");
        assert_eq!(payload["code"], "OOM");
        assert!(payload.get("detail").is_none());
        assert_eq!(payload["logRecord"]["detail"], "Out of memory");
        assert_eq!(payload["logRecord"]["id"], "log-1");
        assert_eq!(payload["logRecord"]["context"]["device"], "cuda");
        assert_eq!(envelope.payload["logRecord"]["context"]["taskIds"], json!(ids));
        assert_eq!(envelope.payload["logRecord"]["context"]["taskIdsOmitted"], 5);
    }

    #[test]
    fn batch_stderr_is_session_scoped_and_single_file_diagnostics_keep_their_task() {
        let ids: Vec<_> = (0..180).map(|i| format!("task-{i}")).collect();
        for line in ["\rTotal progress: 100%|##########| 1/1", "decoder warning"] {
            let shared = super::batch_stderr_record(&ids, line);
            assert!(shared.task_id.is_none());
            assert_eq!(shared.context["taskIds"].as_array().unwrap().len(), 32);
            assert_eq!(shared.context["taskIdsOmitted"], 148);
            let single = super::batch_stderr_record(&ids[..1], line);
            assert_eq!(single.task_id.as_deref(), Some("task-0"));
            assert!(!single.context.contains_key("taskIds"));
        }
        assert!(super::batch_stderr_record(&[], "idle").task_id.is_none());
    }

    #[test]
    fn native_fault_headers_accept_only_faulthandler_status_lines() {
        for line in ["Windows fatal exception: code 0xc000001d", "Windows fatal exception: illegal instruction"] {
            assert_eq!(super::native_fault_status(line), Some(0xC000001D_u32 as i32));
        }
        assert_eq!(super::native_fault_status("Windows fatal exception: access violation"), Some(0xC0000005_u32 as i32));
        for line in ["illegal instruction", "Warning: Windows fatal exception: illegal instruction",
                     "Windows fatal exception: code 0xc000001d extra", "Windows fatal exception: code 0x123"] {
            assert!(super::native_fault_status(line).is_none(), "{line}");
        }
    }

    #[test]
    fn worker_failure_phase_only_accepts_bounded_stage_identifiers() {
        let envelope = |stage: &str| serde_json::from_value(json!({
            "type": "task_stage", "taskId": "task-1", "payload": { "stage": stage }
        })).unwrap();
        assert_eq!(super::worker_stage(&envelope("checking_device"), "fallback"), Some(("task-1".into(), "checking_device".into())));
        for stage in ["", "C:/private/input.wav", "loading\nmodel"] {
            assert!(super::worker_stage(&envelope(stage), "fallback").is_none());
        }
        assert!(super::worker_stage(&envelope(&"x".repeat(65)), "fallback").is_none());
        let probe_stage = serde_json::from_value(json!({
            "type": "runtime_gpu_probe_stage", "taskId": "probe-1", "payload": { "stage": "stft" }
        })).unwrap();
        assert_eq!(super::worker_stage(&probe_stage, "fallback"), Some(("probe-1".into(), "stft".into())));
    }

    #[test]
    fn runtime_queries_allow_python_probe_to_report_its_own_timeout() {
        for (command, probe_seconds) in [("runtime_info", 180 + 60), ("runtime_install_plan", 180), ("recover_runtime", 180)] {
            assert!(super::query_timeout(command).unwrap().as_secs() > probe_seconds, "{command}");
        }
        assert!(super::query_timeout("runtime_env_sizes").unwrap().as_secs() >= 180 + 180);
    }

    #[test]
    fn hardware_inventory_uses_bootstrap_without_an_installed_torch_runtime() {
        assert!(super::requires_bootstrap_python("runtime_hardware_inventory"));
        assert_eq!(super::select_worker_python("runtime_hardware_inventory", "bootstrap", None).unwrap(), "bootstrap");
        assert_eq!(super::query_timeout("runtime_hardware_inventory"), Some(std::time::Duration::from_secs(90)));
        assert!(!super::transactional_runtime_command("runtime_hardware_inventory"));
    }

    #[test]
    fn gpu_probe_uses_active_runtime_with_supervised_completion_without_directory_transactions() {
        for command in ["runtime_gpu_probe", "runtime_gpu_probe_report"] {
            assert!(!super::requires_bootstrap_python(command));
            assert_eq!(super::select_worker_python(command, "bootstrap", Some("active-rocm".into())).unwrap(), "active-rocm");
            assert!(super::select_worker_python(command, "bootstrap", None).is_err());
            assert!(!super::recovery_query(command));
            assert!(!super::transactional_runtime_command(command));
        }
        assert!(super::supervised_runtime_command("runtime_gpu_probe"));
        assert!(super::deferred_terminal_command("runtime_gpu_probe"));
        assert!(super::requires_background_result("runtime_gpu_probe"));
        assert!(!super::mark_terminal_before_exit("runtime_gpu_probe"));
        for event in ["runtime_gpu_probe_finished", "error", "task_cancelled"] {
            assert!(super::is_background_terminal_event("runtime_gpu_probe", event));
        }
        for event in ["runtime_gpu_probe_started", "runtime_gpu_probe_stage"] {
            assert!(!super::is_background_terminal_event("runtime_gpu_probe", event));
        }
        assert!(!super::supervised_runtime_command("runtime_gpu_probe_report"));
        assert_eq!(super::query_timeout("runtime_gpu_probe_report"), Some(std::time::Duration::from_secs(15)));
    }

    #[test]
    fn gpu_probe_excludes_inference_and_environment_changes_until_its_lease_is_released() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let inference = super::acquire_runtime_access(&access, "infer").unwrap();
        assert!(super::acquire_runtime_access(&access, "runtime_gpu_probe").is_err());
        drop(inference);
        let probe = super::acquire_runtime_access(&access, "runtime_gpu_probe").unwrap();
        for command in ["infer", "runtime_gpu_probe", "runtime_gpu_probe_report", "activate_runtime", "delete_runtime",
                        "install_runtime", "rollback_runtime", "recover_runtime", "update_runtime_core", "manage_plugin"] {
            assert!(super::acquire_runtime_access(&access, command).is_err(), "probe must exclude {command}");
        }
        drop(probe);
        assert!(super::acquire_runtime_access(&access, "infer").is_ok());
        access.lock().unwrap().recovery_required = true;
        for command in ["runtime_gpu_probe", "runtime_gpu_probe_report"] {
            assert!(super::acquire_runtime_access(&access, command).err().unwrap().to_string().contains("RUNTIME_RECOVERY_REQUIRED"));
        }
    }

    #[test]
    fn worker_scratch_is_scoped_and_cleans_orphaned_child_files() {
        let first = super::worker_scratch("infer_workflow", &json!(null)).unwrap().unwrap();
        let second = super::worker_scratch("run_operation", &json!(null)).unwrap().unwrap();
        assert_ne!(first.path(), second.path());
        assert!(super::worker_scratch("list_nodes", &json!(null)).unwrap().is_none());
        let path = first.path().to_path_buf();
        let nested = path.join("pymss-audio-aborted");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("vocals.wav"), b"partial audio").unwrap();
        drop(first);
        assert!(!path.exists());
        assert!(second.path().exists());
    }

    #[test]
    fn cancelled_task_ids_survive_logging_for_supervisor_notification() {
        use std::collections::HashSet;
        use std::sync::Mutex;
        let registered = vec!["plugin_manage_test".to_string(), "linked".to_string()];
        let cancelled = Mutex::new(HashSet::from([registered[0].clone(), "foreign".into()]));
        let mut notifications = super::take_cancelled_tasks(&cancelled, &registered);
        assert!(!notifications.is_empty(), "exit logging must see cancellation");
        // A cancellation arriving during exit logging is included in the same ACK batch.
        cancelled.lock().unwrap().insert(registered[1].clone());
        notifications.extend(super::take_cancelled_tasks(&cancelled, &registered));
        assert_eq!(notifications, registered);
        assert!(super::take_cancelled_tasks(&cancelled, &registered).is_empty());
        assert!(cancelled.lock().unwrap().contains("foreign"));
    }

    #[test]
    fn plugin_source_info_uses_bootstrap_without_an_active_runtime() {
        assert_eq!(super::select_worker_python("plugin_source_info", "bootstrap", None).unwrap(), "bootstrap");
    }

    #[test]
    fn plugin_source_overrides_require_developer_mode_and_snapshot_the_settings() {
        let source = json!({"mode": "local", "localPath": "C:/plugins"});
        let mut command = std::process::Command::new("python");
        command.env("PYMSS_STUDIO_PLUGIN_SOURCE_OVERRIDE", "inherited");
        super::apply_plugin_source_override(&mut command, false, &source).unwrap();
        let value = command.get_envs().find(|(key, _)| *key == "PYMSS_STUDIO_PLUGIN_SOURCE_OVERRIDE").unwrap().1;
        assert!(value.is_none());
        super::apply_plugin_source_override(&mut command, true, &source).unwrap();
        let value = command.get_envs().find(|(key, _)| *key == "PYMSS_STUDIO_PLUGIN_SOURCE_OVERRIDE").unwrap().1.unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&value.to_string_lossy()).unwrap(), source);
        super::apply_plugin_source_override(&mut command, true, &serde_json::Value::Null).unwrap();
        assert!(command.get_envs().find(|(key, _)| *key == "PYMSS_STUDIO_PLUGIN_SOURCE_OVERRIDE").unwrap().1.is_none());
    }

    #[test]
    fn operation_output_scopes_use_the_same_directory_as_python() {
        let root = std::env::temp_dir().join("pymss-operation-scope");
        let default = root.join("outputs");
        for payload in [json!({}), json!({"outputDir": null}), json!({"outputDir": ""})] {
            assert_eq!(super::operation_output_directory(&payload, &default).unwrap(), std::path::absolute(&default).unwrap());
        }
        assert_eq!(super::operation_output_directory(&json!({"outputDir": "relative"}), &default).unwrap(), std::path::absolute(root.join("relative")).unwrap());
        assert_eq!(super::operation_output_directory(&json!({"outputDir": " spaced "}), &default).unwrap(), std::path::absolute(root.join(" spaced ")).unwrap());
        assert_eq!(super::operation_output_directory(&json!({"outputDir": &default}), &default).unwrap(), std::path::absolute(&default).unwrap());
        assert!(super::operation_output_directory(&json!({"outputDir": []}), &default).is_err());
    }

    #[test]
    fn operation_workers_must_emit_a_terminal_result_even_after_a_successful_exit() {
        assert!(super::requires_background_result("run_operation"));
        assert!(super::requires_background_result("manage_plugin"));
        assert!(!super::requires_background_result("list_operations"));
    }

    #[test]
    fn config_sync_excludes_inference_and_model_downloads() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        for command in ["infer", "infer_workflow", "download_model"] {
            let user = super::acquire_runtime_access(&access, command).unwrap();
            let prepare = super::acquire_runtime_access(&access, "prepare_catalog_configs").unwrap();
            drop(prepare);
            assert!(super::acquire_runtime_access(&access, "sync_catalog_configs").is_err());
            drop(user);
            let sync = super::acquire_runtime_access(&access, "sync_catalog_configs").unwrap();
            assert!(super::acquire_runtime_access(&access, command).is_err());
            drop(sync);
        }
    }

    #[test]
    fn core_update_excludes_parallel_runtime_users_in_both_directions() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let inference = super::acquire_runtime_access(&access, "infer").unwrap();
        let workflow = super::acquire_runtime_access(&access, "infer_workflow").unwrap();
        assert!(super::acquire_runtime_access(&access, "update_runtime_core").is_err());
        drop(inference);
        assert!(super::acquire_runtime_access(&access, "update_runtime_core").is_err());
        drop(workflow);

        let update = super::acquire_runtime_access(&access, "update_runtime_core").unwrap();
        for command in [
            "infer",
            "infer_workflow",
            "env_info",
            "list_models",
            "run_operation",
            "test_connection",
            "update_runtime_core",
        ] {
            let result = super::acquire_runtime_access(&access, command);
            assert!(result.is_err(), "{command} must wait for the core update");
            assert!(result.err().unwrap().to_string().contains("RUNTIME_BUSY"));
        }
        for command in ["runtime_info", "runtime_env_sizes", "runtime_install_plan"] {
            assert!(super::acquire_runtime_access(&access, command).is_err(), "{command}");
        }
        assert!(super::acquire_runtime_access(&access, "runtime_core_versions").unwrap().is_none());
        assert!(super::acquire_runtime_access(&access, "health").unwrap().is_none());
        drop(update);
        assert!(super::acquire_runtime_access(&access, "infer").is_ok());
    }

    #[test]
    fn runtime_install_and_rollback_exclude_all_environment_users_and_each_other() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        for maintenance in ["install_runtime", "rollback_runtime", "recover_runtime"] {
            let lease = super::acquire_runtime_access(&access, maintenance).unwrap();
            for command in ["infer", "env_info", "runtime_info", "runtime_env_sizes",
                            "runtime_install_plan", "manage_plugin", "install_plugin", "manage_optional_package",
                            "diagnose_rocm", "install_runtime", "rollback_runtime", "recover_runtime"] {
                assert!(super::acquire_runtime_access(&access, command).is_err(), "{maintenance} must exclude {command}");
            }
            assert!(super::acquire_runtime_access(&access, "runtime_core_versions").unwrap().is_none());
            drop(lease);
        }
        let query = super::acquire_runtime_access(&access, "runtime_info").unwrap();
        assert!(super::acquire_runtime_access(&access, "install_runtime").is_err());
        drop(query);
        access.lock().unwrap().recovery_required = true;
        assert!(super::acquire_runtime_access(&access, "infer").err().unwrap().to_string().contains("RUNTIME_RECOVERY_REQUIRED"));
        assert!(super::acquire_runtime_access(&access, "update_runtime_core").is_err());
        assert!(super::acquire_runtime_access(&access, "recover_runtime").is_ok());
        access.lock().unwrap().process_exit_unconfirmed = true;
        assert!(super::acquire_runtime_access(&access, "recover_runtime").is_err());
        assert!(super::acquire_runtime_access(&access, "install_runtime").is_err());
    }

    #[test]
    #[ignore = "child process fixture"]
    fn runtime_cancel_process_fixture() {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }

    #[test]
    fn runtime_cancel_rpc_wait_releases_child_mutex_and_observes_both_leases_released() {
        use std::sync::{mpsc, Arc, Mutex};
        use std::time::{Duration, Instant};
        for command in ["install_runtime", "runtime_gpu_probe"] {
            let access = Mutex::new(super::RuntimeAccess::default());
            let application = Mutex::new(super::RuntimeAccess::default());
            let runtime_lease = super::acquire_runtime_access(&access, command).unwrap();
            let application_lease = super::acquire_runtime_access(&application, "application_operation").unwrap();
            let completion = Arc::new(super::RuntimeMaintenanceCompletion::default());
            let test_module = module_path!().split_once("::").unwrap().1;
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &format!("{test_module}::runtime_cancel_process_fixture"), "--ignored"])
                .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
                .spawn().unwrap();
            let child = Arc::new(Mutex::new(child));
            let (finished, receive_finished) = mpsc::channel();
            std::thread::scope(|scope| {
                let child_for_waiter = child.clone();
                let completion_for_waiter = completion.clone();
                let access_for_waiter = &access;
                let application_for_waiter = &application;
                scope.spawn(move || {
                    let result = super::cancel_runtime_maintenance_worker("completion-child-fixture", child_for_waiter, completion_for_waiter);
                    let runtime_available = super::acquire_runtime_access(access_for_waiter, "infer").is_ok();
                    let application_available = super::acquire_runtime_access(application_for_waiter, "update_runtime_core").is_ok();
                    finished.send((result, runtime_available, application_available)).unwrap();
                });
                let until = Instant::now() + Duration::from_secs(2);
                let mut stopped_without_mutex = false;
                while Instant::now() < until {
                    if let Ok(mut child) = child.try_lock() {
                        if child.try_wait().unwrap().is_some() { stopped_without_mutex = true; break; }
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                let waited_for_completion = receive_finished.try_recv().is_err();
                let runtime_was_exclusive = super::acquire_runtime_access(&access, "infer").is_err();
                // This is the same producer operation used by the real supervisor.
                completion.complete_after_release(runtime_lease, application_lease, Ok(())).unwrap();
                let (result, runtime_available, application_available) = receive_finished.recv_timeout(Duration::from_secs(2)).unwrap();
                assert!(stopped_without_mutex, "Cancellation kept the child mutex while waiting for recovery");
                assert!(waited_for_completion, "Cancellation RPC returned before supervisor completion");
                assert!(runtime_was_exclusive);
                result.unwrap();
                assert!(runtime_available && application_available, "Completion was published before both leases were released");
            });
        }
    }

    #[test]
    fn a_cancelled_worker_is_asked_to_exit_before_it_is_terminated() {
        let dir = tempfile::tempdir().unwrap();
        let request = dir.path().join("cancel");
        // Stands in for an inference worker: it exits on its own once the request appears.
        #[cfg(windows)]
        let child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &format!(
                "while (-not (Test-Path -LiteralPath '{}')) {{ Start-Sleep -Milliseconds 20 }}; Start-Sleep -Milliseconds 250; exit 7",
                request.display()
            )])
            .spawn()
            .unwrap();
        #[cfg(unix)]
        let child = std::process::Command::new("sh")
            .args(["-c", &format!("while [ ! -e '{}' ]; do sleep 0.02; done; sleep 0.25; exit 7", request.display())])
            .spawn()
            .unwrap();

        let shared_child = std::sync::Arc::new(std::sync::Mutex::new(child));
        let stop_done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let started = std::time::Instant::now();
        // Verify the child mutex stays non-blockingly lockable while stop_cooperatively is still waiting.
        let lock_probe = std::sync::Arc::clone(&shared_child);
        let probe_done = std::sync::Arc::clone(&stop_done);
        let probe_request = request.clone();
        let probe_handle = std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while !probe_request.exists() && !probe_done.load(std::sync::atomic::Ordering::Acquire) {
                assert!(std::time::Instant::now() < deadline, "cancel file was not created");
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let mut acquired_while_waiting = false;
            while !probe_done.load(std::sync::atomic::Ordering::Acquire) {
                if let Ok(_guard) = lock_probe.try_lock() {
                    acquired_while_waiting = true;
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            acquired_while_waiting
        });
        super::stop_cooperatively(&shared_child, &request, None);
        stop_done.store(true, std::sync::atomic::Ordering::Release);

        assert!(probe_handle.join().unwrap(), "child mutex was held throughout cooperative cancel wait");
        assert!(started.elapsed() < super::COOPERATIVE_CANCEL_TIMEOUT);
        assert_eq!(shared_child.lock().unwrap().try_wait().unwrap().and_then(|status| status.code()), Some(7));
        assert!(!request.exists());
    }

    #[test]
    fn inference_payloads_name_their_cancellation_request() {
        let request = super::cancel_request_path("operation-1");
        let mut payload = serde_json::json!({ "taskId": "task" });
        super::attach_cancel_request(&mut payload, &request).unwrap();
        assert_eq!(payload["cancelFile"], request.to_string_lossy().as_ref());
        assert_ne!(request, super::cancel_request_path("operation-2"));
        assert!(super::attach_cancel_request(&mut serde_json::json!([]), &request).is_err());
    }

    #[test]
    fn cancellation_uses_registered_command_even_with_custom_task_ids() {
        let registry = super::BACKGROUND_TASKS.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
        for command in ["install_runtime", "runtime_gpu_probe"] {
            let id = "arbitrary-rocm-maintenance-id";
            let completion = std::sync::Arc::new(super::RuntimeMaintenanceCompletion::default());
            registry.lock().unwrap().insert(id.into(), std::sync::Arc::new(super::BackgroundTask {
                command: command.into(), runtime_tree: None, completion: Some(completion.clone()),
                inference_launch: None, cancel_request: None,
                terminal_state: std::sync::Arc::new(super::BackgroundTerminalState::default()),
            }));
            assert!(super::defers_task_cancellation(id));
            let captured = super::runtime_maintenance_completion(id).unwrap();
            assert!(std::sync::Arc::ptr_eq(&captured, &completion));
            registry.lock().unwrap().remove(id);
            completion.complete_after_release((), (), Ok(())).unwrap();
            assert!(captured.wait(std::time::Duration::ZERO, || {}).is_ok());
        }
        assert!(!super::defers_task_cancellation("runtime_install_unregistered"));
        for command in ["install_runtime", "rollback_runtime", "recover_runtime", "runtime_install_plan"] {
            assert!(super::requires_bootstrap_python(command));
        }
        assert!(super::is_background_terminal_event("rollback_runtime", "runtime_rollback_finished"));
    }

    #[test]
    fn failed_gpu_probe_cancellation_cannot_become_a_late_success() {
        use std::sync::{Arc, Mutex};
        let access = Mutex::new(super::RuntimeAccess::default());
        let application = Mutex::new(super::RuntimeAccess::default());
        let runtime_lease = super::acquire_runtime_access(&access, "runtime_gpu_probe").unwrap();
        let application_lease = super::acquire_runtime_access(&application, "application_operation").unwrap();
        let test_module = module_path!().split_once("::").unwrap().1;
        let child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &format!("{test_module}::runtime_cancel_process_fixture"), "--ignored"])
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let child = Arc::new(Mutex::new(child));
        let poisoned_child = child.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poisoned_child.lock().unwrap();
            panic!("worker process lock failure fixture");
        }).join();
        let completion = Arc::new(super::RuntimeMaintenanceCompletion::default());
        let error = super::cancel_runtime_maintenance_worker("failed-probe-cancel-fixture", child.clone(), completion.clone())
            .unwrap_err().to_string();
        assert!(error.contains("worker process lock poisoned"));
        {
            let mut child = child.lock().unwrap_err().into_inner();
            super::terminate_worker(&mut child).unwrap();
        }
        assert!(super::acquire_runtime_access(&access, "infer").is_err());
        assert_eq!(completion.complete_after_release(runtime_lease, application_lease, Ok(())), Err(error.clone()));
        assert_eq!(completion.wait(std::time::Duration::ZERO, || {}), Err(error));
        assert!(super::acquire_runtime_access(&access, "infer").is_ok());
    }

    #[test]
    fn plugin_management_excludes_execution_and_runtime_switching() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let operation = super::acquire_runtime_access(&access, "run_operation").unwrap();
        assert!(super::acquire_runtime_access(&access, "manage_plugin").is_err());
        drop(operation);
        let management = super::acquire_runtime_access(&access, "manage_plugin").unwrap();
        for command in ["infer", "list_operations", "list_nodes", "plugin_marketplace", "manage_plugin",
                        "activate_runtime", "delete_runtime", "update_runtime_core"] {
            assert!(super::acquire_runtime_access(&access, command).is_err(), "{command}");
        }
        drop(management);
        assert!(super::acquire_runtime_access(&access, "plugin_marketplace").is_ok());
    }

    #[test]
    fn plugin_management_result_is_terminal_but_logs_are_not() {
        assert!(is_background_terminal_event("manage_plugin", "plugin_manage_result"));
        assert!(is_background_terminal_event("manage_plugin", "error"));
        assert!(is_background_terminal_event("manage_plugin", "task_cancelled"));
        assert!(!is_background_terminal_event("manage_plugin", "plugin_stage"));
        assert!(!is_background_terminal_event("manage_plugin", "plugin_log"));
    }

    #[test]
    fn plugin_marketplace_source_uses_the_validated_settings_snapshot() {
        for (stored, expected) in [(serde_json::Value::Null, "auto"), (json!("invalid"), "auto"),
                                   (json!("github"), "github"), (json!("gitcode"), "gitcode")] {
            let mut command = std::process::Command::new("python");
            command.env("PYMSS_PLUGINS_SOURCE", "inherited");
            super::apply_plugin_marketplace_source(&mut command, Some(&stored));
            let source = command.get_envs().find(|(key, _)| *key == "PYMSS_PLUGINS_SOURCE").unwrap().1.unwrap();
            assert_eq!(source, expected);
        }
    }

    #[test]
    fn plugin_installs_share_access_and_keep_other_operations_excluded_until_all_exit() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let install = super::runtime_access_command("manage_plugin", &json!({"action": "install"}));
        let first = super::acquire_runtime_access(&access, install).unwrap();
        let second = super::acquire_runtime_access(&access, install).unwrap();
        for command in ["infer", "run_operation", "manage_plugin", "plugin_marketplace", "activate_runtime", "delete_runtime", "update_runtime_core"] {
            assert!(super::acquire_runtime_access(&access, command).is_err(), "{command}");
        }
        drop(first);
        assert!(super::acquire_runtime_access(&access, "run_operation").is_err());
        drop(second);
        let reader = super::acquire_runtime_access(&access, "run_operation").unwrap();
        assert!(super::acquire_runtime_access(&access, install).is_err());
        drop(reader);
        let update = super::acquire_runtime_access(&access, "update_runtime_core").unwrap();
        assert!(super::acquire_runtime_access(&access, install).is_err());
        drop(update);
        assert_eq!(super::runtime_access_command("manage_plugin", &json!({"action":"update"})), "manage_plugin");
        assert_eq!(super::runtime_access_command("run_operation", &json!({"action":"install"})), "run_operation");
    }

    #[test]
    fn plugin_update_checks_share_runtime_access_without_admitting_writers() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let command = super::runtime_access_command("manage_plugin", &json!({"action": "check_updates"}));
        let info = super::acquire_runtime_access(&access, "runtime_info").unwrap();
        let check = super::acquire_runtime_access(&access, command).unwrap();
        let inference = super::acquire_runtime_access(&access, "infer").unwrap();
        for writer in ["manage_plugin", "install_plugin", "update_runtime_core", "activate_runtime", "runtime_gpu_probe"] {
            assert!(super::acquire_runtime_access(&access, writer).is_err(), "{writer}");
        }
        drop(info);
        drop(check);
        drop(inference);
        let update = super::acquire_runtime_access(&access, "update_runtime_core").unwrap();
        assert!(super::acquire_runtime_access(&access, command).is_err());
        drop(update);
        assert_eq!(super::runtime_access_command("run_operation", &json!({"action": "check_updates"})), "run_operation");
    }

    #[test]
    fn remote_core_version_queries_do_not_reserve_or_recover_the_runtime() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let update = super::acquire_runtime_access(&access, "update_runtime_core").unwrap();
        assert!(super::acquire_runtime_access(&access, "runtime_core_versions").unwrap().is_none());
        assert!(!super::recovery_query("runtime_core_versions"));
        assert!(super::acquire_runtime_access(&access, "infer").is_err());
        drop(update);
        let application_update = super::acquire_runtime_access(&access, "update_runtime_core").unwrap();
        assert!(super::acquire_runtime_access(&access, "application_operation").is_err());
        drop(application_update);
    }

    #[test]
    fn plugin_inventory_recovery_requires_exclusive_runtime_access() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let reader = super::acquire_runtime_access(&access, "infer").unwrap();
        for payload in [json!({"recoverBinding": true}), json!({"forceVerify": true})] {
            let command = super::runtime_access_command("plugin_marketplace", &payload);
            assert!(super::acquire_runtime_access(&access, command).is_err());
        }
        assert!(super::acquire_runtime_access(&access, super::runtime_access_command("plugin_marketplace", &json!({}))).is_ok());
        drop(reader);
        let recovery = super::acquire_runtime_access(&access, super::runtime_access_command("plugin_marketplace", &json!({"recoverBinding": true}))).unwrap();
        assert!(super::acquire_runtime_access(&access, "infer").is_err());
        drop(recovery);
    }

    #[test]
    fn only_the_model_list_downloads_catalog_updates() {
        assert!(super::refreshes_model_catalog("list_models"));
        for command in ["infer", "serve", "infer_workflow", "model_info", "download_model", "env_info"] {
            assert!(!super::refreshes_model_catalog(command));
        }
    }

    #[test]
    fn runtime_release_notifications_cover_queries_without_restarting_binding_recovery() {
        for command in ["list_models", "list_nodes", "describe_operation", "optional_package_status", "run_operation", "plugin_marketplace"] {
            let event = super::runtime_release_event(command, &json!({})).unwrap();
            assert_eq!(event["type"], "runtime_access_released");
            assert_eq!(event["payload"], json!({"command": command}));
        }
        for payload in [json!({"recoverBinding": true}), json!({"forceVerify": true})] {
            assert!(super::runtime_release_event("plugin_marketplace", &payload).is_none());
            assert!(super::runtime_release_event("list_models", &payload).is_some());
        }
        for payload in [json!({"recoverBinding": false}), json!({"recoverBinding": "true"}), json!({"forceVerify": false})] {
            assert!(super::runtime_release_event("plugin_marketplace", &payload).is_some());
        }
    }

    #[test]
    fn runtime_release_notifications_wait_until_all_runtime_users_have_finished() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let event = || super::runtime_release_event("list_nodes", &json!({}));
        let inference = super::acquire_runtime_access(&access, "infer").unwrap();
        for _ in 0..3 {
            let query = super::acquire_runtime_access(&access, "list_nodes").unwrap();
            drop(query);
            assert!(super::runtime_idle_release_event(&access, event()).is_none());
        }
        drop(inference);
        assert!(super::runtime_idle_release_event(&access, event()).is_some());

        let first_install = super::acquire_runtime_access(&access, "install_plugin").unwrap();
        let last_install = super::acquire_runtime_access(&access, "install_plugin").unwrap();
        drop(first_install);
        assert!(super::runtime_idle_release_event(&access, event()).is_none());
        drop(last_install);
        assert!(super::runtime_idle_release_event(&access, event()).is_some());

        let update = super::acquire_runtime_access(&access, "update_runtime_core").unwrap();
        assert!(super::runtime_idle_release_event(&access, event()).is_none());
        drop(update);
        assert!(super::runtime_idle_release_event(&access, event()).is_some());
    }

    #[test]
    fn core_preparation_shares_runtime_access_but_never_admits_concurrent_maintenance() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let prepare = super::runtime_access_command("update_runtime_core", &json!({"prepareOnly": true}));
        let inference = super::acquire_runtime_access(&access, "infer").unwrap();
        let preparation = super::acquire_runtime_access(&access, prepare).unwrap();
        let operation = super::acquire_runtime_access(&access, "run_operation").unwrap();
        for writer in ["update_runtime_core", "install_runtime", "rollback_runtime", "recover_runtime",
                       "activate_runtime", "delete_runtime", "manage_plugin", "install_plugin", "manage_optional_package", "runtime_gpu_probe"] {
            assert!(super::acquire_runtime_access(&access, writer).is_err(), "{writer}");
        }
        drop(inference);
        drop(preparation);
        drop(operation);
        for writer in ["update_runtime_core", "install_runtime", "rollback_runtime", "recover_runtime", "install_plugin", "manage_optional_package", "runtime_gpu_probe"] {
            let mutation = super::acquire_runtime_access(&access, writer).unwrap();
            assert!(super::acquire_runtime_access(&access, prepare).is_err(), "{writer}");
            drop(mutation);
        }
        for payload in [json!({}), json!({"prepareOnly": false}), json!({"prepareOnly": "true"})] {
            assert_eq!(super::runtime_access_command("update_runtime_core", &payload), "update_runtime_core");
        }
        assert!(super::deferred_terminal_command("update_runtime_core"));
        assert!(super::is_background_terminal_event("update_runtime_core", "runtime_core_update_plan"));
        assert!(super::supervised_runtime_command("update_runtime_core"));
        assert!(!super::mark_terminal_before_exit("update_runtime_core"));
        assert!(!super::runtime_transaction_recovery_required("update_runtime_core", &json!({"prepareOnly": true})));
        for payload in [json!({}), json!({"prepareOnly": false}), json!({"prepareOnly": "true"})] {
            assert!(super::runtime_transaction_recovery_required("update_runtime_core", &payload));
        }
    }

    #[test]
    fn successful_shared_preparation_preserves_another_tasks_unconfirmed_process_failure() {
        let mut access = super::RuntimeAccess::default();
        access.complete_supervision(false, Some("RUNTIME_PROCESS_EXIT_UNCONFIRMED: child alive"), true);
        access.complete_supervision(false, None, false);
        assert!(access.recovery_required);
        assert!(access.process_exit_unconfirmed);
        access.complete_supervision(false, Some("RUNTIME_RECOVERY_FAILED: another error"), false);
        assert!(access.process_exit_unconfirmed);
        access.complete_supervision(true, None, false);
        assert!(!access.recovery_required);
        assert!(!access.process_exit_unconfirmed);
    }

    #[test]
    fn optional_package_publication_and_uninstall_exclude_runtime_users() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let operation = super::acquire_runtime_access(&access, "run_operation").unwrap();
        assert!(super::acquire_runtime_access(&access, "manage_optional_package").is_err());
        drop(operation);
        let mutation = super::acquire_runtime_access(&access, "manage_optional_package").unwrap();
        for command in ["infer", "run_operation", "optional_package_status", "update_runtime_core", "manage_optional_package"] {
            assert!(super::acquire_runtime_access(&access, command).is_err(), "{command}");
        }
        drop(mutation);
        assert!(super::acquire_runtime_access(&access, "run_operation").is_ok());
    }

    #[test]
    fn core_preparation_scratch_is_owned_until_the_worker_exits() {
        let payload = json!({"prepareOnly": true});
        let first = super::worker_scratch("update_runtime_core", &payload).unwrap().unwrap();
        let second = super::worker_scratch("update_runtime_core", &payload).unwrap().unwrap();
        let orphan = first.path().join("plan/resolve-report.json");
        fs::create_dir_all(orphan.parent().unwrap()).unwrap();
        fs::write(&orphan, b"partial resolution").unwrap();
        drop(first);
        assert!(!orphan.exists());
        assert!(second.path().is_dir());
        assert!(super::worker_scratch("update_runtime_core", &json!({"prepareOnly": false})).unwrap().is_none());
    }

    #[test]
    fn runtime_access_lease_can_follow_background_process_and_release_on_failure() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let lease = super::acquire_runtime_access(&access, "update_runtime_core").unwrap();
        std::thread::scope(|scope| {
            scope.spawn(move || drop(lease)).join().unwrap();
        });
        let fail_start = || -> crate::error::AppResult<()> {
            let _lease = super::acquire_runtime_access(&access, "infer")?;
            Err(crate::error::AppError::Worker(
                "process start failed".into(),
            ))
        };
        assert!(fail_start().is_err());
        assert!(super::acquire_runtime_access(&access, "update_runtime_core").is_ok());
    }

    #[test]
    fn application_update_excludes_native_operations_for_their_thread_lifetime() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let operation = super::acquire_runtime_access(&access, "application_operation").unwrap();
        assert!(super::acquire_runtime_access(&access, "update_runtime_core").is_err());
        std::thread::scope(|scope| scope.spawn(move || drop(operation)).join().unwrap());
        let update = super::acquire_runtime_access(&access, "update_runtime_core").unwrap();
        assert!(super::acquire_runtime_access(&access, "application_operation").is_err());
        drop(update);
        assert!(super::acquire_runtime_access(&access, "application_operation").is_ok());
    }

    #[test]
    fn editor_creation_and_update_reservations_exclude_each_other() {
        let update = super::acquire_application_update().unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                // A delayed open request arriving after update reservation must fail.
                assert!(super::acquire_application_operation().is_err());
            }).join().unwrap();
        });
        drop(update);

        std::thread::scope(|scope| {
            let (started, pending) = std::sync::mpsc::channel();
            let (resume, wait) = std::sync::mpsc::channel();
            let opening = scope.spawn(move || {
                let _creation_access = super::acquire_application_operation().unwrap();
                started.send(()).unwrap();
                // Cover an open request awaiting the shared window-creation gate.
                wait.recv().unwrap();
            });
            pending.recv().unwrap();
            let blocked = super::acquire_application_update().is_err();
            resume.send(()).unwrap();
            opening.join().unwrap();
            assert!(blocked);
        });
        assert!(super::acquire_application_update().is_ok());
    }

    #[test]
    fn connection_test_prefers_active_runtime_and_falls_back_to_bootstrap() {
        assert_eq!(
            super::select_worker_python(
                "test_connection",
                "bootstrap-python",
                Some("active-python".into()),
            )
            .unwrap(),
            "active-python",
        );
        assert_eq!(
            super::select_worker_python("test_connection", "bootstrap-python", None).unwrap(),
            "bootstrap-python",
        );
    }

    #[test]
    fn runtime_management_ignores_active_runtime_but_inference_requires_it() {
        assert!(super::requires_bootstrap_python("discover_external_runtimes"));
        assert_eq!(
            super::select_worker_python(
                "install_runtime",
                "bootstrap-python",
                Some("active-python".into()),
            )
            .unwrap(),
            "bootstrap-python",
        );
        assert!(super::select_worker_python("infer", "bootstrap-python", None).is_err());
    }

    fn temp_root(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "pymss-worker-{label}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    struct ResourceFixture(std::path::PathBuf);

    impl ResourceFixture {
        fn new(label: &str) -> Self {
            let root = temp_root(label);
            fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn file(&self, path: &Path) {
            assert!(path.starts_with(&self.0));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"resource").unwrap();
        }
    }

    impl Drop for ResourceFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn worker_resource_layouts_keep_the_flat_fallback_last() {
        let fixture = ResourceFixture::new("worker-layout");
        let resource = fixture.0.join("resources");
        assert_eq!(super::resource_worker_path(&resource), None);
        let candidates = [
            resource.join("python/worker.py"),
            resource.join("_up_/python/worker.py"),
            resource.join("resources/python/worker.py"),
            resource.join("worker.py"),
        ];
        for candidate in candidates.iter().rev() {
            fixture.file(candidate);
            assert_eq!(
                super::resource_worker_path(&resource),
                Some(candidate.clone())
            );
        }
    }

    #[test]
    fn worker_lookup_retains_its_existing_exists_check() {
        let fixture = ResourceFixture::new("worker-exists");
        let worker = fixture.0.join("python/worker.py");
        fs::create_dir_all(&worker).unwrap();
        assert_eq!(super::resource_worker_path(&fixture.0), Some(worker));
    }

    #[test]
    fn embedded_python_preserves_root_and_platform_specific_filename_priority() {
        for windows in [true, false] {
            let fixture = ResourceFixture::new("embedded-layout");
            let resource = fixture.0.join("Pymss.app/Contents/Resources");
            let exe = fixture.0.join("Pymss.app/Contents/MacOS");
            let roots = [
                resource.join("python-runtime"),
                resource.join("_up_/python-runtime"),
                resource.join("resources/python-runtime"),
                exe.join("python-runtime"),
            ];
            let names = if windows {
                ["python.exe", "Scripts/python.exe"]
            } else {
                ["bin/python3", "bin/python"]
            };
            assert_eq!(
                super::embedded_python_from(Some(&resource), &exe, windows),
                None
            );
            for root in roots.iter().rev() {
                for name in names.iter().rev() {
                    let candidate = root.join(name);
                    fixture.file(&candidate);
                    assert_eq!(
                        super::embedded_python_from(Some(&resource), &exe, windows),
                        Some(candidate)
                    );
                }
            }
            assert_eq!(
                super::embedded_python_from(None, &exe, windows),
                Some(roots[3].join(names[0]))
            );
        }
    }

    #[test]
    fn embedded_python_skips_directories_named_like_interpreters() {
        let fixture = ResourceFixture::new("embedded-file-type");
        let resource = fixture.0.join("resources");
        let exe = fixture.0.join("portable");
        fs::create_dir_all(resource.join("python-runtime/python.exe")).unwrap();
        let python = exe.join("python-runtime/python.exe");
        fixture.file(&python);
        assert_eq!(
            super::embedded_python_from(Some(&resource), &exe, true),
            Some(python)
        );
    }

    #[test]
    fn bin_candidates_only_include_app_owned_directories() {
        let fixture = ResourceFixture::new("bin-layout");
        let resource = fixture.0.join("resources");
        let exe = fixture.0.join("portable");
        let expected = vec![
            resource.join("bin"),
            resource.join("_up_/bin"),
            resource.join("resources/bin"),
            exe.join("bin"),
        ];
        assert_eq!(
            super::bundled_bin_candidates(Some(&resource), &exe),
            expected
        );
        fs::create_dir_all(&expected[1]).unwrap();
        fs::create_dir_all(&expected[3]).unwrap();
        fixture.file(&expected[2]);
        let hits = super::bundled_bin_candidates(Some(&resource), &exe)
            .into_iter()
            .filter(|dir| dir.is_dir())
            .collect::<Vec<_>>();
        assert_eq!(hits, vec![expected[1].clone(), expected[3].clone()]);
        assert_eq!(
            super::bundled_bin_candidates(None, &exe),
            vec![exe.join("bin")]
        );
        let duplicate = super::bundled_bin_candidates(Some(&exe), &exe);
        assert_eq!(duplicate[0], duplicate[3]);
    }

    #[test]
    fn worker_python_environment_drops_host_python_and_conda_overrides() {
        let mut command = std::process::Command::new("python");
        for key in super::HOST_PYTHON_ENV_VARS {
            command.env(key, "host-runtime");
        }

        command.env("NUMBA_CACHE_DIR", "host-runtime");
        command.env("PIP_CACHE_DIR", "host-runtime");
        let cache_root = Path::new("user-data/temp");
        super::isolate_python_environment(&mut command, cache_root);

        for key in super::HOST_PYTHON_ENV_VARS {
            let (_, value) = command
                .get_envs()
                .find(|(name, _)| *name == std::ffi::OsStr::new(key))
                .unwrap_or_else(|| panic!("{key} was not explicitly removed"));
            assert!(value.is_none(), "{key} still leaks into the Worker");
        }
        let (_, no_user_site) = command
            .get_envs()
            .find(|(name, _)| *name == std::ffi::OsStr::new("PYTHONNOUSERSITE"))
            .expect("PYTHONNOUSERSITE was not configured");
        assert_eq!(no_user_site, Some(std::ffi::OsStr::new("1")));
        for (key, directory) in [
            ("NUMBA_CACHE_DIR", "numba-cache"),
            ("PIP_CACHE_DIR", "pip-cache"),
        ] {
            let (_, value) = command
                .get_envs()
                .find(|(name, _)| *name == std::ffi::OsStr::new(key))
                .unwrap();
            assert_eq!(value, Some(cache_root.join(directory).as_os_str()));
        }
    }

    #[cfg(windows)]
    #[test]
    fn worker_native_fault_reports_the_active_python_frame() {
        let temporary = tempfile::tempdir().unwrap();
        let mut command = std::process::Command::new("python");
        command.env("PYTHONFAULTHANDLER", "").arg("-I");
        super::isolate_python_environment(&mut command, temporary.path());
        command.current_dir(temporary.path()).args(["-c", r#"
import ctypes, faulthandler
ctypes.windll.kernel32.SetErrorMode(0x0002)
assert faulthandler.is_enabled(), 'Worker native fault diagnostics are disabled'
def trigger_worker_native_fault():
    faulthandler._raise_exception(0xC000001D, 1)
trigger_worker_native_fault()
"#]);
        let output = command.output().expect("Python is required for native fault validation");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success(), "The native fault must terminate its disposable process");
        let fault = stderr.lines().find_map(super::native_fault_status);
        assert_eq!(fault, Some(0xC000001D_u32 as i32), "{stderr}");
        let failure = super::native_worker_failure(output.status.code(), fault).expect("Native status was lost");
        assert!(failure.contains("Windows illegal instruction (0xC000001D)"), "{failure}");
        assert!(stderr.contains("trigger_worker_native_fault"), "{stderr}");
    }

    #[test]
    fn bundled_env_selection_preserves_canonical_path_overlap_and_missing_path_behavior() {
        let fixture = ResourceFixture::new("env-overlap");
        let user = fixture.0.join("user");
        let bundled = fixture.0.join("bundled");
        fs::create_dir_all(&user).unwrap();
        fs::create_dir_all(&bundled).unwrap();
        let canonical_user = user.canonicalize().ok();
        assert_eq!(
            super::distinct_bundled_runtime_env(canonical_user.clone(), Some(user.join("."))),
            None
        );
        assert_eq!(
            super::distinct_bundled_runtime_env(canonical_user.clone(), Some(bundled.clone())),
            Some(bundled.clone())
        );
        assert_eq!(
            super::distinct_bundled_runtime_env(canonical_user.clone(), None),
            None
        );
        assert_eq!(
            super::distinct_bundled_runtime_env(None, Some(bundled.clone())),
            Some(bundled)
        );
        let missing = fixture.0.join("missing");
        assert_eq!(
            super::distinct_bundled_runtime_env(None, Some(missing.clone())),
            None
        );
        assert_eq!(
            super::distinct_bundled_runtime_env(canonical_user, Some(missing.clone())),
            Some(missing)
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_venv_interpreter_remains_usable_by_business_commands() {
        use std::os::unix::fs::symlink;
        let unique = temp_root("venv-python-symlink");
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.tmp").join(unique.file_name().unwrap());
        fs::create_dir_all(&root).unwrap();
        let fixture = ResourceFixture(root);
        let base = fixture.0.join("base/bin/python3");
        let python = fixture.0.join("runtime-envs/mlx/bin/python");
        fixture.file(&base);
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        symlink(&base, &python).unwrap();
        let pointer = fixture.0.join("runtime-envs/active-runtime.json");
        let expected = python.parent().unwrap().canonicalize().unwrap().join("python");
        for recorded in [python.to_string_lossy().to_string(), "mlx/bin/python".to_string()] {
            fs::write(&pointer, serde_json::to_vec(&json!({
                "pythonPath": recorded, "backend": "mlx"
            })).unwrap()).unwrap();
            let resolved = super::resolve_active_runtime_record(&pointer).unwrap().0;
            let active = super::active_path_backend_matches(&pointer, &resolved).then_some(resolved);
            let selected = super::select_worker_python("plugin_marketplace", "bootstrap", active);
            assert!(selected.is_ok(), "an installed MLX venv was rejected: {selected:?}");
            assert_eq!(selected.unwrap(), expected.to_string_lossy());
        }
    }

    #[test]
    fn active_pointer_resolution_accepts_existing_relative_and_absolute_paths_without_rewriting() {
        let fixture = ResourceFixture::new("pointer-resolution");
        let python = fixture.0.join("cpu/bin/python");
        fixture.file(&python);
        let pointer = fixture.0.join("active-runtime.json");
        for path in [
            "cpu/bin/python".to_string(),
            python.to_string_lossy().to_string(),
        ] {
            let bytes = serde_json::to_vec(
                &json!({"pythonPath": path, "backend": "cpu", "source": "bundled", "custom": true}),
            )
            .unwrap();
            fs::write(&pointer, &bytes).unwrap();
            assert_eq!(
                super::resolve_active_runtime_record(&pointer),
                Some((
                    python.canonicalize().unwrap().to_string_lossy().to_string(),
                    Some("bundled".into())
                ))
            );
            assert_eq!(fs::read(&pointer).unwrap(), bytes);
        }
        for bytes in [
            b"{}".as_slice(),
            b"not json",
            br#"{"pythonPath":"missing/python"}"#,
            br#"{"pythonPath":"cpu"}"#,
        ] {
            fs::write(&pointer, bytes).unwrap();
            assert_eq!(super::resolve_active_runtime_record(&pointer), None);
            assert_eq!(fs::read(&pointer).unwrap(), bytes);
        }
    }

    #[cfg(unix)]
    #[test]
    fn active_pointer_keeps_the_posix_venv_executable_link() {
        let fixture = ResourceFixture::new("venv-pointer");
        let bootstrap = fixture.0.join("bundle/python-runtime/bin/python3");
        fixture.file(&bootstrap);
        let runtime_root = fixture.0.join("user/runtime-envs");
        let python = runtime_root.join("cpu/bin/python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink("../../../../bundle/python-runtime/bin/python3", &python)
            .unwrap();
        let pointer = runtime_root.join("active-runtime.json");
        let expected = python
            .parent()
            .unwrap()
            .canonicalize()
            .unwrap()
            .join("python");
        for path in [
            "cpu/bin/python".to_string(),
            python.to_string_lossy().to_string(),
        ] {
            fs::write(
                &pointer,
                serde_json::to_vec(&json!({"backend": "cpu", "pythonPath": path})).unwrap(),
            )
            .unwrap();
            let (resolved, _) = super::resolve_active_runtime_record(&pointer).unwrap();
            assert_eq!(Path::new(&resolved), expected);
            assert_ne!(Path::new(&resolved), python.canonicalize().unwrap());
            assert!(super::active_path_backend_matches(&pointer, &resolved));
            assert_eq!(
                super::select_worker_python(
                    "infer",
                    &bootstrap.to_string_lossy(),
                    Some(resolved.clone())
                )
                .unwrap(),
                resolved,
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn venv_links_sharing_an_executable_do_not_share_runtime_overlays() {
        let fixture = ResourceFixture::new("venv-overlay");
        let bootstrap = fixture.0.join("python-runtime/bin/python3");
        fixture.file(&bootstrap);
        let runtime_root = fixture.0.join("python-runtime/runtime-envs");
        let cpu_python = runtime_root.join("cpu/bin/python");
        let mlx_python = runtime_root.join("mlx/bin/python");
        for python in [&cpu_python, &mlx_python] {
            fs::create_dir_all(python.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink("../../../bin/python3", python).unwrap();
        }
        let overlay = runtime_root.join(".overlays/cpu/generation/site-packages");
        fs::create_dir_all(&overlay).unwrap();
        let pointer = runtime_root.join("active-runtime.json");
        fs::write(
            &pointer,
            serde_json::to_vec(
                &json!({"backend": "cpu", "pythonPath": "cpu/bin/python", "overlayPath": overlay}),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(
            super::is_bundled_runtime_python_path(&pointer, &cpu_python.to_string_lossy()).unwrap()
        );
        assert_eq!(
            super::resolve_runtime_overlay_for_record(
                &pointer,
                &cpu_python.to_string_lossy(),
                std::slice::from_ref(&runtime_root),
            ),
            Some(overlay.canonicalize().unwrap()),
        );
        assert_eq!(
            super::resolve_runtime_overlay_for_record(
                &pointer,
                &mlx_python.to_string_lossy(),
                &[runtime_root],
            ),
            None,
        );
    }

    #[test]
    fn bundled_bootstrap_uses_user_overlay_without_changing_bundle() {
        let fixture = ResourceFixture::new("bundled-user-overlay");
        let bundled = fixture
            .0
            .join("Installed.app/Contents/Resources/python-runtime");
        let python = bundled.join("bin/python3");
        fixture.file(&python);
        let bundled_pointer = bundled.join("runtime-envs/active-runtime.json");
        fs::create_dir_all(bundled_pointer.parent().unwrap()).unwrap();
        let bundled_state = serde_json::to_vec(&json!({
            "backend": "mlx", "source": "bundled", "pythonPath": "../bin/python3",
        }))
        .unwrap();
        fs::write(&bundled_pointer, &bundled_state).unwrap();
        let user_root = fixture.0.join("user/runtime-envs");
        let overlay = user_root.join(".overlays/mlx/generation/site-packages");
        fs::create_dir_all(&overlay).unwrap();
        let user_pointer = user_root.join("active-runtime.json");
        fs::write(
            &user_pointer,
            serde_json::to_vec(&json!({
                "backend": "mlx", "source": "bundled", "pythonPath": python,
                "overlayPath": overlay,
            }))
            .unwrap(),
        )
        .unwrap();
        let active_python = super::resolve_active_runtime_record(&bundled_pointer)
            .unwrap()
            .0;
        assert!(super::is_bundled_runtime_python_path(&bundled_pointer, &active_python).unwrap());
        assert_eq!(
            super::resolve_runtime_overlay_for_record(
                &user_pointer,
                &active_python,
                &[user_root.clone()],
            ),
            Some(overlay.canonicalize().unwrap())
        );
        fs::write(
            &user_pointer,
            serde_json::to_vec(&json!({
                "backend": "mlx", "source": "bundled", "pythonPath": python,
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            super::resolve_runtime_overlay_for_record(&user_pointer, &active_python, &[user_root],),
            None
        );
        assert_eq!(fs::read(bundled_pointer).unwrap(), bundled_state);
    }

    #[test]
    fn runtime_overlay_must_match_the_active_python_and_runtime_root() {
        let fixture = ResourceFixture::new("runtime-overlay");
        let runtime_root = fixture.0.join("runtime-envs");
        let python = runtime_root.join("cpu/bin/python");
        let overlay = runtime_root.join(".overlays/cpu/generation/site-packages");
        let outside = fixture.0.join("outside/site-packages");
        fixture.file(&python);
        fs::create_dir_all(&overlay).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let pointer = runtime_root.join("active-runtime.json");

        fs::write(
            &pointer,
            serde_json::to_vec(&json!({
                "pythonPath": python,
                "backend": "cpu",
                "overlayPath": overlay,
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            super::resolve_runtime_overlay_for_record(
                &pointer,
                &python.to_string_lossy(),
                std::slice::from_ref(&runtime_root),
            ),
            Some(overlay.canonicalize().unwrap()),
        );

        fs::write(
            &pointer,
            serde_json::to_vec(&json!({
                "pythonPath": python,
                "backend": "cpu",
                "overlayPath": outside,
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            super::resolve_runtime_overlay_for_record(
                &pointer,
                &python.to_string_lossy(),
                std::slice::from_ref(&runtime_root),
            ),
            None,
        );
        assert_eq!(
            super::resolve_runtime_overlay_for_record(
                &pointer,
                &fixture.0.join("other-python").to_string_lossy(),
                &[runtime_root],
            ),
            None,
        );
    }

    #[test]
    fn operation_result_is_a_background_terminal_event() {
        assert!(is_background_terminal_event("run_operation", "operation_result"));
        assert!(is_background_terminal_event("run_operation", "error"));
        assert!(is_background_terminal_event("run_operation", "task_cancelled"));
        assert!(!is_background_terminal_event(
            "run_operation",
            "operation_progress"
        ));
    }

    #[test]
    fn editor_export_result_is_a_background_terminal_event() {
        assert!(is_background_terminal_event(
            "export_editor_mix",
            "editor_mix_exported"
        ));
        assert!(is_background_terminal_event("export_editor_mix", "error"));
        assert!(!is_background_terminal_event(
            "export_editor_mix",
            "editor_export_progress"
        ));
    }

    fn write_bundled_pointer(root: &Path, backend: &str, python_path: &str) -> std::path::PathBuf {
        let envs = root.join("python-runtime").join("runtime-envs");
        fs::create_dir_all(&envs).unwrap();
        let active = envs.join("active-runtime.json");
        fs::write(
            &active,
            serde_json::to_vec(&json!({
                "backend": backend,
                "pythonPath": python_path,
                "source": "bundled",
            }))
            .unwrap(),
        )
        .unwrap();
        active
    }

    #[test]
    fn accepts_bundled_mlx_bootstrap_pointer() {
        let root = temp_root("bundled-mlx-pointer");
        let runtime = root.join("python-runtime");
        let python = runtime.join("bin").join("python3");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "stub").unwrap();
        let active = write_bundled_pointer(&root, "mlx", "../bin/python3");

        assert!(super::is_bundled_runtime_python_path(
            &active,
            &fs::canonicalize(&python).unwrap().to_string_lossy(),
        )
        .unwrap());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_bundled_bootstrap_pointer_for_non_mlx_backend() {
        let root = temp_root("bundled-invalid-bootstrap");
        let runtime = root.join("python-runtime");
        let python = runtime.join("bin").join("python3");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "stub").unwrap();
        let active = write_bundled_pointer(&root, "cpu", "../bin/python3");

        assert!(!super::is_bundled_runtime_python_path(
            &active,
            &fs::canonicalize(&python).unwrap().to_string_lossy(),
        )
        .unwrap());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_bundled_pointer_that_escapes_the_package() {
        let root = temp_root("bundled-outside-pointer");
        let outside = root.join("outside").join("python3");
        fs::create_dir_all(outside.parent().unwrap()).unwrap();
        fs::write(&outside, "stub").unwrap();
        let active = write_bundled_pointer(&root, "mlx", "../../outside/python3");

        assert!(!super::is_bundled_runtime_python_path(
            &active,
            &fs::canonicalize(&outside).unwrap().to_string_lossy(),
        )
        .unwrap());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_bundled_environment_with_the_wrong_backend_directory() {
        let root = temp_root("bundled-wrong-backend");
        let envs = root.join("python-runtime").join("runtime-envs");
        let python = envs.join("cpu").join("bin").join("python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "stub").unwrap();
        let active = write_bundled_pointer(&root, "cuda", "cpu/bin/python");

        assert!(!super::is_bundled_runtime_python_path(
            &active,
            &fs::canonicalize(&python).unwrap().to_string_lossy(),
        )
        .unwrap());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn active_user_pointer_requires_a_matching_known_backend() {
        let root = temp_root("active-pointer-backend");
        let active = root.join("active-runtime.json");
        let python = root
            .join("runtime-envs")
            .join("cuda")
            .join("bin")
            .join("python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "stub").unwrap();
        let python = fs::canonicalize(python).unwrap();
        fs::write(
            &active,
            serde_json::to_vec(&json!({"backend": "cuda", "pythonPath": python.to_string_lossy()}))
                .unwrap(),
        )
        .unwrap();
        assert!(super::active_path_backend_matches(
            &active,
            &python.to_string_lossy()
        ));

        fs::write(
            &active,
            serde_json::to_vec(&json!({"backend": "mlx", "pythonPath": python.to_string_lossy()}))
                .unwrap(),
        )
        .unwrap();
        assert!(!super::active_path_backend_matches(
            &active,
            &python.to_string_lossy()
        ));

        let xpu = root
            .join("runtime-envs")
            .join("xpu")
            .join("Scripts")
            .join("python.exe");
        fs::create_dir_all(xpu.parent().unwrap()).unwrap();
        fs::write(&xpu, "stub").unwrap();
        let xpu = fs::canonicalize(xpu).unwrap();
        fs::write(
            &active,
            serde_json::to_vec(&json!({"backend": "xpu", "pythonPath": xpu.to_string_lossy()}))
                .unwrap(),
        )
        .unwrap();
        assert!(super::active_path_backend_matches(
            &active,
            &xpu.to_string_lossy()
        ));
        assert_eq!(
            super::xpu_fp16_amp(super::interpreter_backend_name(&xpu.to_string_lossy()).as_deref(), None),
            Some("1")
        );
        assert_eq!(super::xpu_fp16_amp(Some("xpu"), Some("0")), None);
        assert_eq!(super::xpu_fp16_amp(Some("cuda"), None), None);
        assert_eq!(super::xpu_fp16_amp(Some("cpu"), None), None);

        fs::write(
            &active,
            serde_json::to_vec(
                &json!({"backend": "../outside", "pythonPath": python.to_string_lossy()}),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(!super::active_path_backend_matches(
            &active,
            &python.to_string_lossy()
        ));

        fs::write(
            &active,
            serde_json::to_vec(&json!({"pythonPath": python.to_string_lossy()})).unwrap(),
        )
        .unwrap();
        assert!(!super::active_path_backend_matches(
            &active,
            &python.to_string_lossy()
        ));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn registered_interpreter_is_selected_only_through_its_registration() {
        let root = temp_root("registered-runtime");
        let python = root.join("vendor").join("bin").join("python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::create_dir_all(root.join("external")).unwrap();
        fs::write(&python, "stub").unwrap();
        let other = root.join("other").join("bin").join("python");
        fs::create_dir_all(other.parent().unwrap()).unwrap();
        fs::write(&other, "stub").unwrap();
        fs::write(
            root.join("external").join("registration.json"),
            serde_json::to_vec(&json!({"pythonPath": python.to_string_lossy(), "torchBackend": "xpu"})).unwrap(),
        )
        .unwrap();
        let pointer = |python: &Path, backend: &str| {
            fs::write(
                root.join("active-runtime.json"),
                serde_json::to_vec(&json!({"backend": backend, "pythonPath": python.to_string_lossy()})).unwrap(),
            )
            .unwrap();
        };
        let expected = super::runtime_python_command_path(&python).unwrap().to_string_lossy().into_owned();

        pointer(&python, "external");
        assert_eq!(super::active_python(&root, None, true).unwrap(), Some(expected.clone()));
        let registration =
            super::active_external_registration(&root, &root.join("active-runtime.json"), &expected, true).unwrap();
        assert_eq!(registration.torch_backend.as_deref(), Some("xpu"));
        let without_developer_mode = super::active_python(&root, None, false).unwrap();
        if cfg!(any(windows, target_os = "linux")) {
            assert_eq!(without_developer_mode, Some(expected));
        } else {
            assert_eq!(without_developer_mode, None);
        }
        // Another interpreter, or the registered one under a managed backend name, is not accepted.
        pointer(&other, "external");
        assert_eq!(super::active_python(&root, None, false).unwrap(), None);
        assert_eq!(super::active_python(&root, None, true).unwrap(), None);
        pointer(&python, "cuda");
        assert_eq!(super::active_python(&root, None, true).unwrap(), None);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn captured_environment_extends_the_worker_paths() {
        let separator = super::path_separator();
        let environment: super::CapturedEnvironment = serde_json::from_value(json!({
            "set": {"ASCEND_HOME_PATH": "/cann"},
            "prepend": {"PYTHONPATH": "/cann/python", "PATH": "/cann/bin", "PYMSS_TEST_UNSET_PATH": "/cann/lib"},
            "append": {"PATH": "/cann/tools"},
        }))
        .unwrap();
        let mut command = std::process::Command::new("python");
        command
            .env("PATH", format!("/studio/tools{separator}/usr/bin"))
            .env("PYTHONPATH", "/overlay")
            .env_remove("PYMSS_TEST_UNSET_PATH");
        super::apply_captured_environment(&mut command, &environment);
        let value = |name: &str| {
            command
                .get_envs()
                .find(|(key, _)| *key == std::ffi::OsStr::new(name))
                .and_then(|(_, value)| value)
                .map(|value| value.to_string_lossy().into_owned())
        };
        assert_eq!(value("ASCEND_HOME_PATH").as_deref(), Some("/cann"));
        assert_eq!(value("PYTHONPATH"), Some(format!("/cann/python{separator}/overlay")));
        assert_eq!(value("PATH"), Some(format!("/cann/bin{separator}/studio/tools{separator}/usr/bin{separator}/cann/tools")));
        assert_eq!(value("PYMSS_TEST_UNSET_PATH").as_deref(), Some("/cann/lib"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn host_interpreter_does_not_load_libraries_mounted_for_studio() {
        let mount = std::env::temp_dir().join(".mount_studio");
        let library = |command: &std::process::Command| {
            command
                .get_envs()
                .find(|(key, _)| *key == std::ffi::OsStr::new("LD_LIBRARY_PATH"))
                .map(|(_, value)| value.map(|value| value.to_string_lossy().into_owned()))
        };
        let vendor = std::env::temp_dir().join("vendor-lib");
        let mut command = std::process::Command::new("python");
        command.env("LD_LIBRARY_PATH", std::env::join_paths([mount.join("usr").join("lib"), vendor.clone()]).unwrap());
        super::detach_appimage_libraries(&mut command, Some(mount.as_os_str()));
        assert_eq!(library(&command), Some(Some(vendor.to_string_lossy().into_owned())));

        command.env("LD_LIBRARY_PATH", mount.join("usr").join("lib"));
        super::detach_appimage_libraries(&mut command, Some(mount.as_os_str()));
        assert_eq!(library(&command), Some(None));
    }

    #[test]
    fn external_runtime_pointer_requires_developer_mode_and_an_explicit_debug_override() {
        let root = temp_root("external-debug-runtime");
        let active = root.join("active-runtime.json");
        let python = root
            .join("external")
            .join("cuda")
            .join("bin")
            .join("python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "stub").unwrap();
        let python = fs::canonicalize(python).unwrap();

        fs::write(
            &active,
            serde_json::to_vec(&json!({
                "backend": "cuda",
                "pythonPath": python.to_string_lossy(),
                "debugOverride": true,
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(super::active_debug_override_path_allowed(
            &active,
            &python.to_string_lossy(),
            true,
        ));
        assert!(!super::active_debug_override_path_allowed(
            &active,
            &python.to_string_lossy(),
            false,
        ));
        let resolved = super::resolve_active_runtime_record(&active).unwrap().0;
        for command in ["env_info", "plugin_marketplace", "list_nodes", "run_operation", "manage_plugin"] {
            for developer_mode in [false, true] {
                let allowed = super::active_debug_override_path_allowed(&active, &resolved, developer_mode);
                let selected = super::select_worker_python(command, "bootstrap", allowed.then(|| resolved.clone()));
                if developer_mode {
                    assert_eq!(selected.unwrap(), resolved, "{command}");
                } else {
                    assert!(selected.is_err(), "{command}");
                }
            }
        }

        fs::write(
            &active,
            serde_json::to_vec(&json!({
                "backend": "cuda",
                "pythonPath": python.to_string_lossy(),
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(!super::active_debug_override_path_allowed(
            &active,
            &python.to_string_lossy(),
            true,
        ));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn recognizes_only_known_rocm_offload_arch_diagnostics() {
        for line in [
            "Fatal error in launcher: Unable to create process using 'D:\\a\\python.exe'",
            "[WARNING] offload-arch failed with return code 1",
            "[stderr]",
            "[rocm_sdk] offload-arch not found",
        ] {
            assert!(super::is_rocm_offload_arch_diagnostic(line));
        }
        assert!(!super::is_rocm_offload_arch_diagnostic(
            "unrelated Python traceback"
        ));
    }

    #[test]
    fn logging_envelopes_never_replace_command_results() {
        for event_type in [
            "worker_log",
            "task_log",
            "download_log",
            "optional_package_log",
            "runtime_install_log",
            "runtime_core_update_log",
        ] {
            let envelope: super::WorkerEnvelope = serde_json::from_value(
                serde_json::json!({"type": event_type, "payload": {"message": "line"}}),
            )
            .unwrap();
            assert!(super::is_log_envelope(&envelope));
            assert!(!super::is_background_terminal_event(
                "infer_workflow",
                event_type
            ));
        }
        let result: super::WorkerEnvelope = serde_json::from_value(
            serde_json::json!({"type": "models", "payload": {"schemaVersion": 1, "models": []}}),
        )
        .unwrap();
        assert!(!super::is_log_envelope(&result));
    }

    #[test]
    fn rocm_stdout_diagnostics_preserve_raw_message_and_operation_scope() {
        for line in [
            "Fatal error in launcher: Unable to create process using 'D:/runtime/python.exe offload-arch'",
            "offload-arch failed with return code 1",
            "[rocm_sdk] offload-arch probe failed",
            "[stderr]",
        ] {
            assert!(super::is_rocm_offload_arch_diagnostic(line));
            let record = super::worker_stdout_diagnostic("env_info", "operation-a", line);
            assert_eq!(record.source, "third_party");
            assert!(record.level.is_none());
            assert_eq!(record.event, "process.stdout");
            assert_eq!(record.logger, "stdout");
            assert_eq!(record.message, line);
            assert_eq!(record.context["command"], "env_info");
            assert_eq!(record.context["operationId"], "operation-a");
            assert!(record.detail.is_none());
        }
    }

    #[test]
    fn progress_sampling_preserves_task_boundaries_and_reports_suppressed_updates() {
        let mut samples = std::collections::HashMap::new();
        let start = std::time::Instant::now();
        assert_eq!(
            super::sample_progress_log(&mut samples, "task-a".into(), start),
            Some(0)
        );
        for _ in 0..50 {
            assert_eq!(
                super::sample_progress_log(&mut samples, "task-a".into(), start),
                None
            );
        }
        assert_eq!(
            super::sample_progress_log(&mut samples, "task-b".into(), start),
            Some(0)
        );
        assert_eq!(
            super::sample_progress_log(
                &mut samples,
                "task-a".into(),
                start + std::time::Duration::from_secs(1)
            ),
            Some(50)
        );
        for index in 0..1000 {
            super::sample_progress_log(&mut samples, format!("task-{index}"), start);
        }
        assert!(samples.len() <= 256);
    }

    #[test]
    fn worker_events_keep_error_context_outside_message() {
        let envelope: super::WorkerEnvelope = serde_json::from_value(serde_json::json!({
            "type": "error", "taskId": "task-a", "requestId": "request-a",
            "payload": {"message": "Allocation failed", "detail": "Traceback\nMemoryError", "nodeId": "node-a", "jobId": "job-a", "code": "OOM"}
        })).unwrap();
        let record = super::record_worker_event("infer_workflow", &envelope, "ERROR");
        assert_eq!(record.message, "Allocation failed");
        assert_eq!(record.source, "worker");
        assert_eq!(record.level.as_deref(), Some("error"));
        assert_eq!(record.detail.as_deref(), Some("Traceback\nMemoryError"));
        assert_eq!(record.node_id.as_deref(), Some("node-a"));
        assert_eq!(record.context["code"], "OOM");
    }

    #[test]
    fn failed_workbench_publication_logs_output_count_not_paths() {
        let path = "D:/Music/token=take-02/stem-0.wav";
        let envelope: super::WorkerEnvelope = serde_json::from_value(serde_json::json!({
            "type": "error", "payload": {
                "code": "WORKFLOW_RUN_FAILED", "message": "Output directory unavailable",
                "files": [path], "outputs": [{"nodeId": "save-a", "stem": "track-a", "path": path}]
            }
        })).unwrap();
        let record = super::record_worker_event("infer_workflow", &envelope, "ERROR");
        assert_eq!(record.context["outputCount"], 1);
        assert!(!serde_json::to_string(&record).unwrap().contains("take-02"));
        assert_eq!(envelope.payload["outputs"][0]["path"], path);
    }

    #[test]
    fn rocm_failure_diagnostics_survive_log_and_report_summaries() {
        let envelope: super::WorkerEnvelope = serde_json::from_value(serde_json::json!({
            "type": "runtime_install_finished",
            "payload": {
                "backend": "rocm", "action": "upgrade", "activated": false,
                "activationValidation": {
                    "status": "failed", "torchVersion": "2.13.0+rocm10.0.0", "hipVersion": "10.0",
                    "stderrLines": ["Authorization: Bearer private-fixture", "RuntimeError: device kernel image is invalid"],
                    "devices": [{"index": 0, "gfx": "gfx1100", "stage": "create-tensor",
                                 "status": "failed", "stableId": "private-id"}]
                },
                "runtimeDiagnostics": {
                    "stage": "gpu-check", "profileId": "win-rocm100-multiarch",
                    "recovery": "previous-runtime-preserved", "installedTargets": ["gfx1100"],
                    "packages": [{"name": "rocm-sdk-device-gfx1100", "version": "10.0.0",
                                  "url": "private-package-url"}],
                    "displayAdapters": [{"name": "AMD Radeon RX 7900 XTX", "vendor": "amd",
                                         "driverVersion": "32.0.32015.16001", "id": "private-id"}]
                }
            }
        })).unwrap();
        let record = super::record_worker_event("install_runtime", &envelope, "WARN");
        let mut report = crate::diagnostic_context::DiagnosticContext::default();
        report.observe(&record);
        let snapshot = report.snapshot();
        let context = &snapshot["issues"][0]["context"];
        assert_eq!(context["activationValidation"]["devices"][0]["stage"], "create-tensor");
        assert_eq!(context["activationValidation"]["hipVersion"], "10.0");
        assert_eq!(context["activationValidation"]["stderrLines"][1], "RuntimeError: device kernel image is invalid");
        assert_eq!(context["runtimeDiagnostics"]["packages"][0]["name"], "rocm-sdk-device-gfx1100");
        assert_eq!(context["runtimeDiagnostics"]["displayAdapters"][0]["driverVersion"], "32.0.32015.16001");
        assert_eq!(context["runtimeDiagnostics"]["recovery"], "previous-runtime-preserved");
        for private in ["private-id", "private-package-url", "private-fixture"] {
            assert!(!serde_json::to_string(&record).unwrap().contains(private));
            assert!(!snapshot.to_string().contains(private));
        }
    }

    #[test]
    fn report_events_retain_workflow_lifecycle_and_tool_counts_without_result_contents() {
        let envelope: super::WorkerEnvelope = serde_json::from_value(serde_json::json!({
            "type": "workflow_execution", "taskId": "task-a",
            "payload": {"event": "node_started", "nodeId": "separate-1", "nodeType": "mss_separate",
                "nodeIndex": 2, "nodeCount": 5, "nodeProgress": 0.25, "overallFraction": 0.1}
        })).unwrap();
        let record = super::record_worker_event("infer_workflow", &envelope, "INFO");
        assert_eq!(record.context["event"], "node_started");
        assert_eq!(record.context["nodeCount"], 5);
        assert_eq!(record.context["nodeProgress"], 0.25);
        let tool: super::WorkerEnvelope = serde_json::from_value(serde_json::json!({
            "type": "operation_result", "requestId": "tool-1",
            "payload": {"operation": "pymss.asr.tool", "outputs": {"report": {"kind": "object", "value": {"succeeded": 1,
                "items": [{"text": "private transcript", "path": "private-input.wav"}],
                "failed": [{"path": "other-private-input.wav"}], "warnings": ["warning"]}}}}
        })).unwrap();
        let record = super::record_worker_event("run_operation", &tool, "WARN");
        assert_eq!(record.context["operation"], "pymss.asr.tool");
        assert_eq!(record.context["succeeded"], 1);
        assert_eq!(record.context["resultCount"], 1);
        assert_eq!(record.context["failedCount"], 1);
        assert_eq!(record.context["warningCount"], 1);
        let json = serde_json::to_string(&record).unwrap();
        assert!(!json.contains("private transcript"));
        assert!(!json.contains("private-input.wav"));
    }

    #[test]
    fn untagged_worker_failures_bind_to_the_request_without_changing_business_envelopes() {
        let envelope: super::WorkerEnvelope = serde_json::from_value(serde_json::json!({
            "type": "error", "payload": {"code": "UNKNOWN_ERROR", "message": "Worker initialization failed"}
        })).unwrap();
        let mut record = super::record_worker_event("infer_workflow", &envelope, "ERROR");
        super::bind_operation_scope(&mut record, Some("operation-a"), Some("batch-parent"));
        assert_eq!(record.context["operationId"], "operation-a");
        assert_eq!(record.task_id.as_deref(), Some("batch-parent"));
        assert!(envelope.task_id.is_none());
        assert!(envelope.request_id.is_none());
    }

    #[test]
    fn operation_scoped_batch_logs_never_inherit_the_first_file_task() {
        let mut record = super::LogRecord::new("pymss", Some("info"), "pymss", "log", "Preparing shared model");
        record.context.insert("taskScope".into(), "operation".into());
        let mut envelope: super::WorkerEnvelope = serde_json::from_value(serde_json::json!({
            "type": "task_log", "taskId": "first-file", "payload": {}
        })).unwrap();
        super::bind_log_envelope_scope(&mut record, &envelope);
        super::bind_operation_scope(&mut record, Some("batch-operation"), Some("first-file"));
        assert!(record.task_id.is_none());
        assert_eq!(record.context["operationId"], "batch-operation");
        envelope.request_id = Some("batch-request".into());
        super::bind_log_envelope_scope(&mut record, &envelope);
        assert!(record.task_id.is_none());
        assert_eq!(record.request_id.as_deref(), Some("batch-request"));

        let mut file_record = super::LogRecord::new("pymss", Some("info"), "pymss", "log", "Separating file");
        super::bind_log_envelope_scope(&mut file_record, &envelope);
        super::bind_operation_scope(&mut file_record, Some("batch-operation"), Some("first-file"));
        assert_eq!(file_record.task_id.as_deref(), Some("first-file"));
        assert_eq!(file_record.context["operationId"], "batch-operation");
    }

    #[cfg(windows)]
    #[test]
    fn runtime_trash_purge_outlives_the_query_that_started_it() {
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};
        let root = tempfile::tempdir().unwrap();
        let trash = root.path().join(".pymss-trash");
        fs::create_dir_all(trash.join("cpu-deleted/Lib")).unwrap();
        fs::write(trash.join("cpu-deleted/Lib/torch.bin"), vec![0u8; 4096]).unwrap();
        let worker_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../python");
        let mut command = Command::new("python");
        command
            .args(["-c", "import sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); from worker_runtime_trash import start_purge; start_purge(Path(sys.argv[2]))"])
            .arg(&worker_dir)
            .arg(&trash)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        // Same lifecycle as a timed worker query such as runtime_env_sizes.
        let deadline = super::process_tree::QueryDeadline::spawn(&mut command, Duration::from_secs(60)).unwrap();
        let status = deadline.child().lock().unwrap().wait().unwrap();
        assert!(status.success());
        assert!(!deadline.finish());
        let until = Instant::now() + Duration::from_secs(20);
        while trash.join("cpu-deleted").exists() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!trash.join("cpu-deleted").exists(), "the purge was terminated with the query job");
    }
}
