//! Reuse one idle inference process while keeping each job independently cancellable.
use std::collections::{BTreeMap, HashSet};
use std::ffi::OsString;
use std::io::Write;
use std::process::{ChildStdin, Command, ExitStatus, Stdio};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::error::{AppError, AppResult};
use crate::python::protocol::WorkerEnvelope;
use crate::session_log;
use crate::state::{AppState, SharedChild};

use super::{
    acquire_application_operation, acquire_worker_runtime_access, attach_cancel_request,
    build_worker_command, cancel_request_path,
    emit_batch_stderr, emit_task_error_details_to_all, emit_task_error_to_all,
    forward_python_terminal_log, is_background_terminal_event, is_rocm_offload_arch_diagnostic,
    log_worker_event_with_scope,
    log_worker_parse_error, mark_task_terminal, native_fault_status, native_signal_failure,
    native_worker_failure,
    read_lossy_lines, registered_task_ids, runtime_idle_release_event, runtime_release_event,
    take_cancelled_tasks, terminate_worker, worker_error_message, worker_scratch, BackgroundTask,
    BackgroundTerminalState, RuntimeAccess, BACKGROUND_TASKS, RUNTIME_ACCESS,
};

#[derive(PartialEq, Eq)]
struct WorkerIdentity {
    program: OsString,
    args: Vec<OsString>,
    env: BTreeMap<OsString, Option<OsString>>,
    activation: Option<Vec<u8>>,
}

impl WorkerIdentity {
    fn from_command(cmd: &Command) -> Self {
        let env: BTreeMap<_, _> = cmd
            .get_envs()
            .map(|(key, value)| (key.to_owned(), value.map(|value| value.to_owned())))
            .collect();
        let activation = env
            .get(std::ffi::OsStr::new("PYMSS_STUDIO_ACTIVE_RUNTIME_FILE"))
            .and_then(Option::as_deref)
            .and_then(|path| std::fs::read(path).ok());
        Self {
            program: cmd.get_program().to_owned(),
            args: cmd.get_args().map(|arg| arg.to_owned()).collect(),
            env,
            activation,
        }
    }
}

struct WarmSession {
    identity: WorkerIdentity,
    child: SharedChild,
    stdin: ChildStdin,
    lines: Receiver<String>,
    stderr_task_ids: Arc<Mutex<Arc<[String]>>>,
    stderr_fault: Arc<AtomicI32>,
    stderr_drained: Receiver<()>,
    /// Shared runtime lease kept while the process sits idle with the runtime's modules loaded,
    /// so the CLI cannot replace them underneath it. Released after the process stops.
    idle_lease: Vec<Arc<std::fs::File>>,
}

static IDLE_SESSION: Mutex<Option<WarmSession>> = Mutex::new(None);
/// Identifies the session currently parked in the idle slot for its release watcher.
static IDLE_GENERATION: AtomicU64 = AtomicU64::new(0);

/// Stop only the parked process when the CLI requests maintenance or GPU memory.
/// A new or resumed job invalidates this watcher.
fn watch_idle_release(root: PathBuf, generation: u64) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        let mut idle = IDLE_SESSION.lock().unwrap_or_else(|err| err.into_inner());
        if idle.is_none() || IDLE_GENERATION.load(Ordering::Acquire) != generation {
            return;
        }
        if crate::cli_access::runtime_release_requested(&root) {
            let session = idle.take();
            drop(idle);
            // Dropping stops the process before its runtime lease is released.
            drop(session);
            return;
        }
    });
}

impl WarmSession {
    fn exited(&self) -> AppResult<bool> {
        let mut child = self
            .child
            .lock()
            .map_err(|_| AppError::Worker("worker process lock poisoned".into()))?;
        Ok(child.try_wait()?.is_some())
    }

    fn stop(&self) -> AppResult<ExitStatus> {
        let mut child = self
            .child
            .lock()
            .map_err(|_| AppError::Worker("worker process lock poisoned".into()))?;
        Ok(terminate_worker(&mut child)?)
    }

    fn set_stderr_tasks(&self, task_ids: &[String]) {
        if let Ok(mut current) = self.stderr_task_ids.lock() {
            *current = Arc::from(task_ids);
        }
    }
}

impl Drop for WarmSession {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

pub(super) fn retire_idle_session() -> AppResult<()> {
    if let Some(session) = take_idle_session()? {
        session.stop()?;
    }
    Ok(())
}

fn needs_idle_accelerator_lease(device: Option<&str>, managed_cpu: impl FnOnce() -> bool) -> bool {
    let normalized = device.map(|value| value.trim().to_ascii_lowercase());
    match normalized.as_deref() {
        Some("cpu") => false,
        None | Some("" | "auto") => !managed_cpu(),
        Some(_) => true,
    }
}

fn can_park_idle_session(access: &RuntimeAccess) -> bool {
    !access.updating && access.installing_plugins == 0 && access.active_inferences == 1
}

fn park_idle_session(
    app: &AppHandle,
    mut session: WarmSession,
    device: Option<&str>,
    accelerator_resident: Option<bool>,
) {
    let Ok(root) = crate::storage::runtime_envs_dir(app) else {
        return;
    };
    let mut idle = IDLE_SESSION.lock().unwrap_or_else(|err| err.into_inner());
    if idle.is_some() || !RUNTIME_ACCESS.lock().is_ok_and(|access| can_park_idle_session(&access)) {
        return;
    }
    // CLI inference shares this lock for its lifetime. If it is running,
    // release the completed model instead of competing for accelerator memory.
    let bundled = session
        .identity
        .env
        .get(std::ffi::OsStr::new("PYMSS_STUDIO_BUNDLED_RUNTIME_ENVS_DIR"))
        .and_then(Option::as_deref)
        .map(std::path::Path::new);
    let requires_accelerator_lease = accelerator_resident.unwrap_or_else(|| {
        needs_idle_accelerator_lease(device, || {
            crate::cli_access::managed_cpu_runtime(
                std::path::Path::new(&session.identity.program),
                &root,
                bundled,
            )
        })
    });
    if requires_accelerator_lease {
        let Ok(lease) = crate::cli_access::resource(&root, crate::cli_access::IDLE_MODEL, true) else {
            return;
        };
        session.idle_lease.push(Arc::new(lease));
    }
    *idle = Some(session);
    let generation = IDLE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
    watch_idle_release(root, generation);
}

fn take_idle_session() -> AppResult<Option<WarmSession>> {
    Ok(IDLE_SESSION
        .lock()
        .map_err(|_| AppError::Worker("warm worker slot lock poisoned".into()))?
        .take())
}

fn open_session(app: &AppHandle, operation_id: &str) -> AppResult<WarmSession> {
    let mut cmd = build_worker_command(app, "serve", None, None, operation_id)?;
    let identity = WorkerIdentity::from_command(&cmd);
    if let Some(mut session) = take_idle_session()? {
        if session.identity == identity && !session.exited()? {
            // The active job already holds its own runtime lease.
            session.idle_lease.clear();
            return Ok(session);
        }
        session.stop()?;
    }
    #[cfg(unix)]
    super::process_tree::configure_worker(&mut cmd);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        let _ = terminate_worker(&mut child);
        return Err(AppError::Worker("missing inference worker pipes".into()));
    };
    let stderr_task_ids = Arc::new(Mutex::new(Arc::<[String]>::default()));
    let stderr_fault = Arc::new(AtomicI32::new(0));
    let (stderr_done, stderr_drained) = mpsc::channel();
    let ids_for_thread = Arc::clone(&stderr_task_ids);
    let fault_for_thread = Arc::clone(&stderr_fault);
    let stderr_app = app.clone();
    std::thread::spawn(move || {
        read_lossy_lines(stderr, |line| {
            if forward_python_terminal_log(&stderr_app, &line) {
                return;
            }
            if let Some(status) = native_fault_status(&line) {
                fault_for_thread.store(status, Ordering::Release);
            }
            let task_ids = ids_for_thread
                .lock()
                .map(|ids| ids.clone())
                .unwrap_or_default();
            emit_batch_stderr(&stderr_app, &task_ids, line);
        });
        let _ = stderr_done.send(());
    });
    let (tx, lines) = mpsc::channel();
    std::thread::spawn(move || {
        read_lossy_lines(stdout, |line| {
            if !line.trim().is_empty() {
                let _ = tx.send(line);
            }
        });
    });
    Ok(WarmSession {
        identity,
        child: Arc::new(Mutex::new(child)),
        stdin,
        lines,
        stderr_task_ids,
        stderr_fault,
        stderr_drained,
        idle_lease: Vec::new(),
    })
}

pub(super) fn spawn_background(
    app: AppHandle,
    state: State<'_, AppState>,
    command: &str,
    task_id: String,
    mut payload: Value,
    operation_id: String,
) -> AppResult<()> {
    let command_name = command.to_string();
    let cancel_request = cancel_request_path(&operation_id);
    attach_cancel_request(&mut payload, &cancel_request)?;
    let application_access = acquire_application_operation()?;
    let runtime_access = acquire_worker_runtime_access(&app, &command_name, &payload)?;
    let release_event = runtime_access
        .as_ref()
        .and_then(|_| runtime_release_event(&command_name, &payload));
    let scratch = worker_scratch(&command_name, &payload)?;
    let (registered_ids, members) = registered_task_ids(&task_id, &payload);
    let launch = Arc::new(tauri::async_runtime::Mutex::new(()));
    let launching = launch.try_lock().expect("new inference launch lock");
    let terminal_state = Arc::new(BackgroundTerminalState::default());
    reserve_job(
        &state,
        &command_name,
        &registered_ids,
        Arc::clone(&launch),
        cancel_request,
        Arc::clone(&terminal_state),
    )?;
    let session = open_session(&app, &operation_id).and_then(|session| {
        session.set_stderr_tasks(&registered_ids);
        let mut tasks = state
            .tasks
            .lock()
            .map_err(|_| AppError::Worker("task registry lock poisoned".into()))?;
        for id in &registered_ids {
            tasks.insert(id.clone(), Arc::clone(&session.child));
        }
        Ok(session)
    });
    let mut session = match session {
        Ok(session) => session,
        Err(error) => {
            unregister_job(&state, &registered_ids);
            return Err(error);
        }
    };
    drop(launching);
    let started_at = Instant::now();
    std::thread::spawn(move || {
        let mut terminal = HashSet::new();
        let mut last_event = None;
        let outcome = collect_job(
            &mut session,
            &app,
            &command_name,
            &task_id,
            &operation_id,
            &payload,
            scratch.as_ref().map(|dir| dir.path()),
            &registered_ids,
            &members,
            &mut terminal,
            &terminal_state,
            &mut last_event,
        );
        terminal_state.mark_finished();
        let cancelled = unregister_job(&app.state::<AppState>(), &registered_ids);
        terminal.extend(cancelled.iter().cloned());
        let missing = registered_ids
            .into_iter()
            .filter(|id| !terminal.contains(id))
            .collect::<Vec<_>>();
        let reusable = matches!(&outcome, Ok((_, true, _)))
            && missing.is_empty()
            && cancelled.is_empty()
            && session.stderr_fault.load(Ordering::Acquire) == 0;
        if reusable {
            session.set_stderr_tasks(&[]);
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            if let Some(access) = runtime_access.as_ref() {
                session.idle_lease = access.external.clone();
            }
            let idle_device = (command_name == "infer")
                .then(|| payload.get("device").and_then(Value::as_str))
                .flatten();
            let accelerator_resident = match &outcome {
                Ok((_, _, resident)) => *resident,
                Err(_) => None,
            };
            park_idle_session(&app, session, idle_device, accelerator_resident);
        } else {
            let status = session.stop().ok();
            let _ = session.stderr_drained.recv_timeout(Duration::from_secs(1));
            if !missing.is_empty() {
                let exit_code = status.and_then(|status| status.code());
                let fault = session.stderr_fault.load(Ordering::Acquire);
                if let Some(message) =
                    native_worker_failure(exit_code, (fault != 0).then_some(fault))
                        .or_else(|| status.as_ref().and_then(native_signal_failure))
                {
                    emit_task_error_details_to_all(
                        &app,
                        &missing,
                        message,
                        Some("WORKER_NATIVE_CRASH"),
                        serde_json::json!({ "exitCode": exit_code }),
                    );
                } else {
                    let message = match &outcome {
                        Ok((0, _, _)) => "Separation worker finished without a result".into(),
                        Ok((code, _, _)) => format!("Separation worker exited with code {code}"),
                        Err(error) => error.to_string(),
                    };
                    emit_task_error_to_all(&app, &missing, message);
                }
            }
            drop(session);
        }
        drop(scratch);
        drop(runtime_access);
        drop(application_access);
        if let Some(event) = last_event {
            let _ = app.emit("pymss://worker-event", &event);
        }
        if let Some(event) = runtime_idle_release_event(&RUNTIME_ACCESS, release_event) {
            let _ = app.emit("pymss://worker-event", event);
        }
        session_log::append(
            &app,
            "INFO",
            "worker.exit",
            vec![
                ("command", command_name),
                ("operationId", operation_id),
                ("taskId", task_id),
                ("cancelled", (!cancelled.is_empty()).to_string()),
                (
                    "status",
                    outcome
                        .map(|(code, _, _)| code.to_string())
                        .unwrap_or_else(|error| error.to_string()),
                ),
                ("durationMs", started_at.elapsed().as_millis().to_string()),
            ],
        );
    });
    Ok(())
}

fn reserve_job(
    state: &AppState,
    command: &str,
    ids: &[String],
    launch: Arc<tauri::async_runtime::Mutex<()>>,
    cancel_request: PathBuf,
    terminal_state: Arc<BackgroundTerminalState>,
) -> AppResult<()> {
    let tasks = state
        .tasks
        .lock()
        .map_err(|_| AppError::Worker("task registry lock poisoned".into()))?;
    let mut background = BACKGROUND_TASKS
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| AppError::Worker("background command registry lock poisoned".into()))?;
    if let Some(id) = ids
        .iter()
        .find(|id| tasks.contains_key(*id) || background.contains_key(*id))
    {
        return Err(AppError::Worker(format!("task already exists: {id}")));
    }
    let record = Arc::new(BackgroundTask {
        command: command.into(),
        runtime_tree: None,
        completion: None,
        inference_launch: Some(launch),
        cancel_request: Some(cancel_request),
        terminal_state,
    });
    for id in ids {
        background.insert(id.clone(), Arc::clone(&record));
    }
    Ok(())
}

fn unregister_job(state: &AppState, ids: &[String]) -> Vec<String> {
    // Keep registration and cancellation atomic with respect to returning the child to the idle slot.
    let mut tasks = state.tasks.lock().unwrap_or_else(|err| err.into_inner());
    let cancelled = take_cancelled_tasks(&state.cancelled_tasks, ids);
    if let Some(registry) = BACKGROUND_TASKS.get() {
        if let Ok(mut registry) = registry.lock() {
            for id in ids {
                registry.remove(id);
            }
        }
    }
    if let Ok(mut terminal) = state.terminal_tasks.lock() {
        for id in ids {
            terminal.remove(id);
        }
    }
    for id in ids {
        tasks.remove(id);
    }
    cancelled
}

fn validate_request_event(envelope: &WorkerEnvelope, operation_id: &str) -> AppResult<()> {
    match envelope.request_id.as_deref() {
        Some(id) if id == operation_id => Ok(()),
        None if envelope.event_type == "error" => {
            Err(AppError::Worker(worker_error_message(envelope)))
        }
        _ => Err(AppError::Worker(
            "Separation worker returned an event for another request".into(),
        )),
    }
}

fn collect_job(
    session: &mut WarmSession,
    app: &AppHandle,
    command: &str,
    task_id: &str,
    operation_id: &str,
    payload: &Value,
    scratch_dir: Option<&Path>,
    registered_ids: &[String],
    members: &HashSet<String>,
    terminal: &mut HashSet<String>,
    terminal_state: &BackgroundTerminalState,
    last_event: &mut Option<WorkerEnvelope>,
) -> AppResult<(i64, bool, Option<bool>)> {
    // Output written after the previous request finished belongs to no task of this request.
    while let Ok(stale) = session.lines.try_recv() {
        if !stale.trim().is_empty() {
            emit_batch_stderr(app, &[], stale);
        }
    }
    let mut message =
        serde_json::json!({ "requestId": operation_id, "command": command, "payload": payload });
    if let Some(dir) = scratch_dir {
        message["scratchDir"] = Value::String(dir.to_string_lossy().into_owned());
    }
    writeln!(session.stdin, "{message}")?;
    session.stdin.flush()?;
    loop {
        let line = match session.lines.recv_timeout(Duration::from_millis(250)) {
            Ok(line) => line,
            Err(RecvTimeoutError::Timeout) if !session.exited()? => continue,
            Err(RecvTimeoutError::Timeout) => {
                // The process exited; keep draining any protocol lines buffered or still
                // being flushed by the stdout reader thread before treating exit as premature.
                match session.lines.recv_timeout(Duration::from_millis(100)) {
                    Ok(line) => line,
                    Err(_) => {
                        return Err(AppError::Worker(
                            "Separation worker exited before finishing the request".into(),
                        ))
                    }
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                return Err(AppError::Worker(
                    "Separation worker exited before finishing the request".into(),
                ))
            }
        };
        let mut envelope = match serde_json::from_str::<WorkerEnvelope>(&line) {
            Ok(envelope) => envelope,
            // The ROCm SDK launcher writes these diagnostics to stdout while a model loads.
            Err(_) if is_rocm_offload_arch_diagnostic(&line) => {
                emit_batch_stderr(app, registered_ids, line);
                continue;
            }
            Err(error) => {
                let record =
                    log_worker_parse_error(app, command, Some(task_id), operation_id, &error, line.len());
                return Err(AppError::Worker(record.message));
            }
        };
        validate_request_event(&envelope, operation_id)?;
        if envelope.event_type == "command_finished" {
            let code = envelope
                .payload
                .get("code")
                .and_then(Value::as_i64)
                .ok_or_else(|| {
                    AppError::Worker("Separation worker returned an invalid exit code".into())
                })?;
            let reusable = envelope
                .payload
                .get("reusable")
                .and_then(Value::as_bool)
                .unwrap_or(code == 0);
            let accelerator_resident = envelope
                .payload
                .get("acceleratorResident")
                .and_then(Value::as_bool);
            return Ok((code, reusable, accelerator_resident));
        }
        if is_background_terminal_event(command, &envelope.event_type) {
            if let Some(id) = envelope
                .task_id
                .as_ref()
                .filter(|id| members.contains(*id))
            {
                terminal.insert(id.clone());
                terminal_state.mark_terminal(id);
                mark_task_terminal(app, id);
            }
        }
        log_worker_event_with_scope(
            app,
            command,
            &mut envelope,
            Some(operation_id),
            Some(task_id),
        );
        if is_background_terminal_event(command, &envelope.event_type)
            && terminal.len() == registered_ids.len()
            && last_event.is_none()
        {
            // The frontend can immediately dispatch the next job after the last terminal event.
            *last_event = Some(envelope);
        } else {
            let _ = app.emit("pymss://worker-event", &envelope);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        needs_idle_accelerator_lease, reserve_job, unregister_job, validate_request_event,
        AppState, WorkerIdentity,
    };
    use crate::python::worker::background_inference_launch;
    use serde_json::json;
    use std::process::Command;
    use std::sync::Arc;

    #[test]
    fn warm_session_identity_changes_with_the_runtime_overlay() {
        let mut cmd = Command::new("python");
        cmd.arg("worker.py")
            .arg("serve")
            .env("PYTHONPATH", "first-overlay");
        let first = WorkerIdentity::from_command(&cmd);
        assert!(first == WorkerIdentity::from_command(&cmd));
        cmd.env("PYTHONPATH", "second-overlay");
        assert!(first != WorkerIdentity::from_command(&cmd));
    }

    #[test]
    fn warm_session_reports_unscoped_protocol_errors_without_accepting_other_frames() {
        let mut envelope = serde_json::from_value(json!({
            "type": "error", "payload": { "message": "Missing inference request ID" }
        }))
        .unwrap();
        assert!(validate_request_event(&envelope, "current")
            .unwrap_err()
            .to_string()
            .contains("Missing inference request ID"));
        envelope.request_id = Some("previous".into());
        assert!(validate_request_event(&envelope, "current")
            .unwrap_err()
            .to_string()
            .contains("another request"));
        assert!(validate_request_event(&envelope, "previous").is_ok());
    }

    #[test]
    fn warm_launch_reserves_batch_ids_before_a_process_exists() {
        let state = AppState::new();
        let (ids, members) = super::registered_task_ids(
            "warm-launch-root",
            &json!({ "tasks": [
                { "taskId": "warm-launch-member" },
                { "taskId": "warm-launch-root" },
                { "taskId": "warm-launch-member" }
            ] }),
        );
        assert_eq!(ids, ["warm-launch-root", "warm-launch-member"]);
        assert_eq!(members.len(), 2);
        assert!(members.contains("warm-launch-member"));
        let launch = Arc::new(tauri::async_runtime::Mutex::new(()));
        let starting = launch.try_lock().unwrap();
        reserve_job(
            &state,
            "infer",
            &ids,
            Arc::clone(&launch),
            std::path::PathBuf::from("cancel-root"),
            Arc::new(super::BackgroundTerminalState::default()),
        )
        .unwrap();
        assert!(state.tasks.lock().unwrap().is_empty());
        let member_launch = background_inference_launch(&ids[1]).unwrap();
        assert!(Arc::ptr_eq(&member_launch, &launch));
        assert!(member_launch.try_lock().is_err());
        assert!(reserve_job(
            &state,
            "infer",
            &ids[1..],
            Arc::new(tauri::async_runtime::Mutex::new(())),
            std::path::PathBuf::from("cancel-member"),
            Arc::new(super::BackgroundTerminalState::default()),
        )
        .is_err());
        drop(starting);
        assert!(member_launch.try_lock().is_ok());
        unregister_job(&state, &ids);
        assert!(background_inference_launch(&ids[1]).is_none());
    }

    #[test]
    fn idle_accelerator_lease_normalizes_device_names() {
        for device in ["cpu", "CPU", "  Cpu  "] {
            assert!(!needs_idle_accelerator_lease(Some(device), || {
                panic!("explicit cpu must not probe managed runtime")
            }));
        }
        for device in [None, Some(""), Some("   "), Some("auto"), Some(" AUTO ")] {
            assert!(!needs_idle_accelerator_lease(device, || true));
            assert!(needs_idle_accelerator_lease(device, || false));
        }
        for device in ["cuda", "CUDA", " xpu "] {
            assert!(needs_idle_accelerator_lease(Some(device), || {
                panic!("explicit accelerator must not probe managed cpu runtime")
            }));
        }
    }

    #[test]
    fn idle_session_can_park_while_readonly_queries_are_running() {
        let access = std::sync::Mutex::new(super::RuntimeAccess::default());
        let infer = crate::python::worker::acquire_runtime_access(&access, "infer").unwrap();
        let metadata = crate::python::worker::acquire_runtime_access(&access, "audio_metadata").unwrap();
        {
            let state = access.lock().unwrap();
            assert_eq!(state.users, 2);
            assert_eq!(state.active_inferences, 1);
            assert!(super::can_park_idle_session(&state));
        }
        let concurrent_workflow =
            crate::python::worker::acquire_runtime_access(&access, "infer_workflow").unwrap();
        {
            let state = access.lock().unwrap();
            assert_eq!(state.active_inferences, 2);
            assert!(!super::can_park_idle_session(&state));
        }
        drop(concurrent_workflow);
        assert!(super::can_park_idle_session(&access.lock().unwrap()));
        drop(metadata);
        drop(infer);
        assert_eq!(access.lock().unwrap().active_inferences, 0);
    }
}
