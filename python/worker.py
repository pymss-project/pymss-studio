from __future__ import annotations

import argparse
import json
import os
import sys

from worker_cancel import TaskCancelled, cancellation_requested, finish_device_work, watch as watch_cancellation
from worker_platform import use_windows_platform_fallback
from worker_protocol import (
    bind_request_id, debug_log, emit, emit_error, is_request_reusable, load_payload,
    protocol_logging, reset_request_reusable,
)
from worker_proxy import ProxyConfigError, configure_process_proxy, load_proxy_config
from worker_rocm import RocmWorkerAbort, rocm_worker_poisoned


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="pymss-studio-worker")
    parser.add_argument("command", nargs="?", default="health")
    parser.add_argument("--payload", help="JSON string or path to a JSON payload file")
    return parser.parse_args(argv[1:])


def run_command(command: str, payload: dict) -> int:
    if command == "runtime_hardware_inventory":
        from worker_runtime_inventory import cmd_runtime_hardware_inventory
        return cmd_runtime_hardware_inventory(payload)
    if command in {"runtime_gpu_probe", "runtime_gpu_probe_report"}:
        from worker_rocm_probe import cmd_runtime_gpu_probe, cmd_runtime_gpu_probe_report
        return cmd_runtime_gpu_probe(payload) if command == "runtime_gpu_probe" else cmd_runtime_gpu_probe_report(payload)
    if command == "network_diagnostics":
        from worker_network_diagnostics import cmd_network_diagnostics
        return cmd_network_diagnostics(payload)
    if command == "plugin_diagnostics":
        from worker_diagnostics import cmd_plugin_diagnostics
        return cmd_plugin_diagnostics(payload)
    if command == "runtime_info":
        from worker_bootstrap import cmd_runtime_info
        return cmd_runtime_info(payload)
    if command == "runtime_install_plan":
        from worker_bootstrap import cmd_runtime_install_plan
        return cmd_runtime_install_plan(payload)
    if command == "recover_runtime":
        from worker_bootstrap import cmd_recover_runtime
        return cmd_recover_runtime(payload)
    if command == "rollback_runtime":
        from worker_bootstrap import cmd_rollback_runtime
        return cmd_rollback_runtime(payload)
    if command == "install_runtime":
        configure_process_proxy(load_proxy_config())
        from worker_bootstrap import cmd_install_runtime
        return cmd_install_runtime(payload)
    if command == "runtime_core_versions":
        configure_process_proxy(load_proxy_config())
        from worker_bootstrap import cmd_runtime_core_versions
        return cmd_runtime_core_versions(payload)
    if command == "update_runtime_core":
        configure_process_proxy(load_proxy_config())
        from worker_bootstrap import cmd_update_runtime_core
        return cmd_update_runtime_core(payload)
    if command == "discover_external_runtimes":
        from worker_runtime_external import cmd_discover_external_runtimes
        return cmd_discover_external_runtimes()
    if command == "probe_external_runtime":
        from worker_runtime_external import cmd_probe_external_runtime
        return cmd_probe_external_runtime(payload)
    if command == "install_external_runtime":
        configure_process_proxy(load_proxy_config())
        from worker_runtime_external import cmd_install_external_runtime
        return cmd_install_external_runtime(payload)
    if command == "remove_external_runtime":
        from worker_runtime_external import cmd_remove_external_runtime
        return cmd_remove_external_runtime(payload)
    if command == "plugin_marketplace":
        configure_process_proxy(load_proxy_config())
        from worker_plugins import cmd_plugin_marketplace
        return cmd_plugin_marketplace(payload)
    if command == "manage_plugin":
        configure_process_proxy(load_proxy_config())
        from worker_plugins import cmd_manage_plugin
        return cmd_manage_plugin(payload)
    if command == "plugin_source_info":
        from worker_plugins import cmd_plugin_source_info
        return cmd_plugin_source_info(payload)
    if command == "optional_package_status":
        from worker_optional_packages import cmd_optional_package_status
        return cmd_optional_package_status(payload)
    if command == "manage_optional_package":
        configure_process_proxy(load_proxy_config())
        from worker_optional_packages import cmd_manage_optional_package
        return cmd_manage_optional_package(payload)
    if command == "activate_runtime":
        from worker_bootstrap import cmd_activate_runtime
        return cmd_activate_runtime(payload)
    if command == "runtime_env_sizes":
        from worker_bootstrap import cmd_runtime_env_sizes
        return cmd_runtime_env_sizes(payload)
    if command == "delete_runtime":
        from worker_bootstrap import cmd_delete_runtime
        return cmd_delete_runtime(payload)
    if command == "remap_custom_model_paths":
        from worker_custom_models import cmd_remap_custom_model_paths
        return cmd_remap_custom_model_paths(payload)
    if command == "test_connection":
        from worker_connection import cmd_test_connection
        return cmd_test_connection(payload)
    # Runtime commands above configure a proxy only when they need the network.
    configure_process_proxy(load_proxy_config())
    if command == "health":
        from worker_models import cmd_health
        return cmd_health()
    if command == "env_info":
        from worker_models import cmd_env_info
        return cmd_env_info()
    if command == "list_models":
        from worker_models import cmd_list_models
        return cmd_list_models(payload)
    if command == "debug_catalog_info":
        from worker_models import cmd_debug_catalog_info
        return cmd_debug_catalog_info(payload)
    if command == "debug_catalog_save":
        from worker_models import cmd_debug_catalog_save
        return cmd_debug_catalog_save(payload)
    if command == "debug_catalog_reset":
        from worker_models import cmd_debug_catalog_reset
        return cmd_debug_catalog_reset(payload)
    if command == "debug_model_config":
        from worker_models import cmd_debug_model_config
        return cmd_debug_model_config(payload)
    if command == "model_info":
        from worker_models import cmd_model_info
        return cmd_model_info(payload)
    if command == "delete_model":
        from worker_models import cmd_delete_model
        return cmd_delete_model(payload)
    if command == "inspect_custom_model":
        from worker_custom_models import cmd_inspect_custom_model
        return cmd_inspect_custom_model(payload)
    if command == "import_custom_model":
        from worker_custom_models import cmd_import_custom_model
        return cmd_import_custom_model(payload)
    if command == "unregister_custom_model":
        from worker_custom_models import cmd_unregister_custom_model
        return cmd_unregister_custom_model(payload)
    if command == "relink_custom_model":
        from worker_custom_models import cmd_relink_custom_model
        return cmd_relink_custom_model(payload)
    if command == "model_storage_summary":
        from worker_models import cmd_model_storage_summary
        return cmd_model_storage_summary(payload)
    if command == "delete_tool_model":
        from worker_models import cmd_delete_tool_model
        return cmd_delete_tool_model(payload)
    if command == "cleanup_model_residual_files":
        from worker_models import cmd_cleanup_model_residual_files
        return cmd_cleanup_model_residual_files(payload)
    if command == "prepare_catalog_configs":
        from worker_download import cmd_prepare_catalog_configs
        return cmd_prepare_catalog_configs(payload)
    if command == "sync_catalog_configs":
        from worker_download import cmd_sync_catalog_configs
        return cmd_sync_catalog_configs(payload)
    if command == "download_model":
        from worker_download import cmd_download_model
        return cmd_download_model(payload)
    if command == "audio_metadata":
        from worker_audio import cmd_audio_metadata
        return cmd_audio_metadata(payload)
    if command == "waveform_peaks":
        from worker_audio import cmd_waveform_peaks
        return cmd_waveform_peaks(payload)
    if command == "export_editor_mix":
        from worker_audio import cmd_export_editor_mix
        return cmd_export_editor_mix(payload)
    if command == "infer":
        from worker_infer import cmd_infer
        return cmd_infer(payload)
    if command == "list_operations":
        from worker_operations import cmd_list_operations
        return cmd_list_operations(payload)
    if command == "describe_operation":
        from worker_operations import cmd_describe_operation
        return cmd_describe_operation(payload)
    if command == "run_operation":
        from worker_operations import cmd_run_operation
        return cmd_run_operation(payload)
    if command == "list_nodes":
        from worker_nodes import cmd_list_nodes
        return cmd_list_nodes(payload)
    if command == "infer_workflow":
        from worker_workflows import cmd_infer_workflow
        return cmd_infer_workflow(payload)
    return emit_error("UNKNOWN_COMMAND", f"Unknown command: {command}")


# Exit status of a worker that stopped at Studio's cancellation request.
CANCELLED_EXIT_CODE = 130


def _cancelled_exit(cancelled: TaskCancelled | None = None) -> int:
    if cancelled is None or not cancelled.device_work_finished:
        finish_device_work()
    return CANCELLED_EXIT_CODE


def run_protocol_command(command: str, payload: dict) -> int:
    with protocol_logging(
        command,
        task_id=payload.get("taskId"),
        job_id=payload.get("jobId"),
        batch=isinstance(payload.get("tasks"), list) and bool(payload["tasks"]),
    ):
        return run_command(command, payload)


def _has_resident_accelerator_model() -> bool:
    infer_mod = sys.modules.get("worker_infer")
    if infer_mod is not None and hasattr(infer_mod, "has_resident_accelerator_separator"):
        if infer_mod.has_resident_accelerator_separator():
            return True
    workflows = sys.modules.get("worker_workflows")
    if workflows is not None and hasattr(workflows, "has_resident_accelerator_separators"):
        if workflows.has_resident_accelerator_separators():
            return True
    return False


def serve() -> int:
    """Run inference commands from stdin and keep the loaded model resident."""
    os.environ["PYMSS_STUDIO_KEEP_MODEL"] = "1"
    os.environ["PYMSS_STUDIO_LOG_TRANSPORT"] = "protocol"
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
            request_id = message.get("requestId")
            if not isinstance(request_id, str) or not request_id:
                raise ValueError("Missing inference request ID")
            command = message.get("command")
            raw_payload = message.get("payload")
            payload = raw_payload if isinstance(raw_payload, dict) else {}
        except (AttributeError, ValueError) as exc:
            emit_error("INVALID_REQUEST", str(exc))
            return 1
        # The resident worker outlives catalog edits, downloads and deletions made by other commands.
        from worker_models import reset_model_catalog_cache
        reset_model_catalog_cache()
        scratch_dir = message.get("scratchDir")
        with bind_request_id(request_id):
            if command not in {"infer", "infer_workflow"}:
                emit_error("UNKNOWN_COMMAND", f"Unknown command: {command}", task_id=payload.get("taskId"))
                emit("command_finished", {"code": 1, "reusable": False})
                return 1
            if command == "infer":
                workflows = sys.modules.get("worker_workflows")
                if workflows is not None and hasattr(workflows, "release_cached_workflow_separators"):
                    workflows.release_cached_workflow_separators()
            else:
                infer_mod = sys.modules.get("worker_infer")
                if infer_mod is not None and hasattr(infer_mod, "release_cached_separator"):
                    infer_mod.release_cached_separator()
            watch_cancellation(payload)
            reset_request_reusable()
            previous_scratch = os.environ.get("PYMSS_SCRATCH_DIR")
            if isinstance(scratch_dir, str) and scratch_dir:
                os.environ["PYMSS_SCRATCH_DIR"] = scratch_dir
            else:
                os.environ.pop("PYMSS_SCRATCH_DIR", None)
            try:
                code = run_protocol_command(command, payload)
            except TaskCancelled as cancelled:
                # Studio has already recorded the cancellation and does not reuse this process.
                return _cancelled_exit(cancelled)
            except RocmWorkerAbort as aborted:
                code = emit_error(getattr(aborted.error, "code", "ROCM_CONTEXT_LOST"), str(aborted.error),
                                  task_id=payload.get("taskId"), extra={"workerRestartRequired": True})
            except ProxyConfigError as exc:
                code = emit_error(exc.code, str(exc), task_id=payload.get("taskId"))
            except Exception as exc:
                import traceback
                code = emit_error("UNKNOWN_ERROR", str(exc), traceback.format_exc(), task_id=payload.get("taskId"))
            finally:
                if previous_scratch is None:
                    os.environ.pop("PYMSS_SCRATCH_DIR", None)
                else:
                    os.environ["PYMSS_SCRATCH_DIR"] = previous_scratch
            if cancellation_requested():
                # Cancelled after the last progress report, while outputs were being written.
                return _cancelled_exit()
            poisoned = rocm_worker_poisoned()
            reusable = (not poisoned) and (code == 0 or is_request_reusable())
            emit("command_finished", {
                "code": (code or 1) if poisoned else code,
                "reusable": reusable,
                "acceleratorResident": _has_resident_accelerator_model(),
            })
            if poisoned or not reusable:
                return code or 1
    return 0


def main(argv: list[str]) -> int:
    use_windows_platform_fallback()
    if len(argv) > 1 and argv[1] == "serve":
        return serve()
    args = parse_args(argv)
    debug_log("worker.start", command=args.command)
    try:
        payload = load_payload(args.payload)
        debug_log("worker.payload", command=args.command, hasPayload=bool(args.payload))
        watch_cancellation(payload)
        code = run_protocol_command(args.command, payload)
        debug_log("worker.exit", command=args.command, code=code)
        return code
    except TaskCancelled as cancelled:
        return _cancelled_exit(cancelled)
    except RocmWorkerAbort as aborted:
        return emit_error(getattr(aborted.error, "code", "ROCM_CONTEXT_LOST"), str(aborted.error),
                          task_id=payload.get("taskId"), extra={"workerRestartRequired": True})
    except ProxyConfigError as exc:
        debug_log("worker.exception", command=args.command, error=str(exc))
        return emit_error(exc.code, str(exc))
    except Exception as exc:
        import traceback
        debug_log("worker.exception", command=args.command, error=str(exc), detail=traceback.format_exc())
        return emit_error("UNKNOWN_ERROR", str(exc), traceback.format_exc())


if __name__ == "__main__":
    exit_code = main(sys.argv)
    if rocm_worker_poisoned():
        # Do not run Torch/driver finalizers against a damaged HIP context.
        # The parent owns process-tree cleanup and releases its runtime lease.
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(exit_code or 1)
    raise SystemExit(exit_code)
