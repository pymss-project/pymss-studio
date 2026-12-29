"""
Workflow inference worker — thin shell over pymss.graph (in-process).

Replaces the legacy v2-graph runtime + pymss CLI fallback. The frontend now
sends a native comfy-mss JSON workflow (litegraph serialize output) or a pymss
YAML workflow dict. We hand it straight to pymss.graph and forward progress as
worker events.

Contract (payload fields, sent by stores/task.ts via start_workflow_inference):
  taskId, workflowName, workflow (dict: comfy-mss JSON or pymss YAML),
  input (str path, single-file mode), inputs ({name: path}, named runtime
  inputs for comfy load nodes),
  tasks (batch mode: [{taskId, input | inputs, output}], ...),
  output, outputFormat, outputLayout, modelDir, source, downloadMethod,
  device, deviceIds, useTta, debug, audioParams, workflowParameters.
"""
from __future__ import annotations

import copy
import gc
import hashlib
import inspect
import json
import math
import os
import re
import shutil
import tempfile
import time
import traceback
from contextlib import ExitStack, contextmanager
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from worker_cancel import raise_if_cancelled
from worker_infer import classify_accelerator_exception, is_oom_error as _is_oom_error
from worker_protocol import emit, emit_error, mark_request_reusable, task_logging
from worker_paths import normalize_output_dir as _normalize_output_dir
from worker_rocm import (
    RocmCompatibilityError, RocmInferenceError, RocmWorkerAbort, assert_rocm_operation_succeeded,
    begin_rocm_operation, rocm_worker_poisoned,
)

if TYPE_CHECKING:
    from worker_workflow_parameters import DownloadFingerprints


_WORKFLOW_CACHE_MIN_FREE_VRAM_BYTES = 3 * 1024 * 1024 * 1024
_WORKFLOW_CACHE_DEFAULT_GPU_MAX_ENTRIES = 4
_PERSISTENT_WORKFLOW_CACHE: Any = None
_RUN_DAG_PARAMS_CACHE: tuple[Any, Any] | None = None


def _keep_loaded_workflow_models() -> bool:
    return os.environ.get("PYMSS_STUDIO_KEEP_MODEL") == "1"


def _classify_workflow_exception(exc: BaseException) -> str:
    """Classify a workflow failure in one pass: 'unrecoverable', 'oom', or 'local'."""
    return classify_accelerator_exception(exc, poisoned=rocm_worker_poisoned())


def _primary_device_index(requested: str | None, device_ids: Any) -> int | None:
    if requested and ":" in requested:
        suffix = requested.rsplit(":", 1)[1].strip()
        try:
            parsed = int(suffix)
            if parsed >= 0:
                return parsed
        except ValueError:
            pass
    raw_ids = device_ids if isinstance(device_ids, list) else ([device_ids] if device_ids is not None else [])
    for raw_id in raw_ids:
        if isinstance(raw_id, bool):
            continue
        try:
            parsed = int(raw_id)
        except (TypeError, ValueError):
            continue
        if parsed >= 0:
            return parsed
    return None


def _file_identity(path_value: Any) -> tuple[int, int] | None:
    if not path_value:
        return None
    try:
        info = Path(path_value).stat()
    except OSError:
        return None
    return info.st_size, info.st_mtime_ns


def _separator_file_identities(separator: Any, kwargs: dict[str, Any]) -> tuple[tuple[str, tuple[int, int] | None], ...]:
    paths: list[str] = []
    for candidate in (
        getattr(separator, "model_path", None),
        getattr(separator, "config_path", None),
        kwargs.get("model_path"),
        kwargs.get("config_path"),
    ):
        text = str(candidate or "").strip()
        if text and text not in paths:
            paths.append(text)
    return tuple((path, _file_identity(path)) for path in paths)


def _workflow_cache_namespace(payload: dict[str, Any]) -> str:
    descriptor = {
        "resolvedInferences": payload.get("resolvedInferences"),
        "modelDir": payload.get("modelDir"),
        "device": _resolve_device(payload),
        "deviceIds": payload.get("deviceIds"),
    }
    blob = json.dumps(descriptor, sort_keys=True, default=str)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:16]


def _query_free_vram(free_vram_fn: Any, device_index: int | None) -> int | None:
    if device_index is not None:
        try:
            return free_vram_fn(device_index)
        except TypeError:
            pass
    return free_vram_fn()


def _gpu_vram_probe(payload: dict[str, Any]) -> tuple[int, Any, Any]:
    """Return (max_entries, free_vram_fn, empty_cache_fn) for workflow model caching."""
    env_override = str(os.environ.get("PYMSS_STUDIO_WORKFLOW_MODEL_CACHE") or "").strip()
    override_entries: int | None = None
    if env_override:
        try:
            parsed = int(env_override)
            if parsed >= 1:
                override_entries = parsed
        except ValueError:
            pass

    requested = _resolve_device(payload)
    if requested == "cpu":
        return override_entries or 1, None, None
    try:
        import torch
    except Exception:
        return override_entries or 1, None, None

    if getattr(getattr(torch, "version", None), "hip", None):
        return override_entries or 1, None, None

    default_device_index = _primary_device_index(requested, payload.get("deviceIds"))
    wants_cuda = requested in {None, "auto", "cuda"} or (requested is not None and requested.startswith("cuda:"))
    if wants_cuda and hasattr(torch, "cuda") and torch.cuda.is_available():
        def free_cuda(device_index: int | None = None) -> int | None:
            try:
                target = default_device_index if device_index is None else device_index
                count_fn = getattr(torch.cuda, "device_count", None)
                device_count = int(count_fn()) if callable(count_fn) else None
                if target is not None and (device_count is None or 0 <= target < device_count):
                    try:
                        free_bytes, _total_bytes = torch.cuda.mem_get_info(target)
                    except TypeError:
                        free_bytes, _total_bytes = torch.cuda.mem_get_info()
                else:
                    free_bytes, _total_bytes = torch.cuda.mem_get_info()
                return int(free_bytes)
            except Exception:
                return None

        def empty_cuda() -> None:
            try:
                torch.cuda.empty_cache()
            except Exception:
                pass

        return override_entries or _WORKFLOW_CACHE_DEFAULT_GPU_MAX_ENTRIES, free_cuda, empty_cuda

    wants_xpu = requested in {None, "auto", "xpu"} or (requested is not None and requested.startswith("xpu:"))
    if wants_xpu and hasattr(torch, "xpu") and torch.xpu.is_available():
        def free_xpu(device_index: int | None = None) -> int | None:
            try:
                mem_info = getattr(torch.xpu, "mem_get_info", None)
                if callable(mem_info):
                    target = default_device_index if device_index is None else device_index
                    count_fn = getattr(torch.xpu, "device_count", None)
                    device_count = int(count_fn()) if callable(count_fn) else None
                    if target is not None and (device_count is None or 0 <= target < device_count):
                        try:
                            free_bytes, _total_bytes = mem_info(target)
                        except TypeError:
                            free_bytes, _total_bytes = mem_info()
                    else:
                        free_bytes, _total_bytes = mem_info()
                    return int(free_bytes)
            except Exception:
                return None
            return None

        def empty_xpu() -> None:
            try:
                torch.xpu.empty_cache()
            except Exception:
                pass

        return override_entries or _WORKFLOW_CACHE_DEFAULT_GPU_MAX_ENTRIES, free_xpu, empty_xpu

    return override_entries or 1, None, None


def _create_workflow_separator_cache(
    graph: Any,
    payload: dict[str, Any],
    *,
    namespace: str = "",
) -> Any:
    base_cls = graph.SeparatorCache
    max_entries, free_vram, empty_cache = _gpu_vram_probe(payload)
    factory = _workflow_snapshot_factory(payload)
    if not isinstance(base_cls, type):
        return base_cls(factory=factory, max_entries=max_entries)

    class _StudioWorkflowSeparatorCache(base_cls):
        def __init__(self) -> None:
            super().__init__(factory=factory, max_entries=max_entries)
            self._studio_namespace = namespace
            self._studio_free_vram = free_vram
            self._studio_empty_cache = empty_cache
            self._studio_min_free_vram = _WORKFLOW_CACHE_MIN_FREE_VRAM_BYTES
            self._studio_identities: dict[str, tuple[tuple[str, tuple[int, int] | None], ...]] = {}
            self._studio_cudnn_benchmark_initial: Any = None

        def _capture_cudnn_benchmark_initial(self, entry: Any) -> None:
            # Multiple resident separators overwrite cudnn.benchmark sequentially.
            # Take ownership of the first pre-cache value and restore it once when empty.
            if not hasattr(entry, "_cudnn_benchmark_initial"):
                return
            initial = getattr(entry, "_cudnn_benchmark_initial", None)
            if initial is not None and self._studio_cudnn_benchmark_initial is None:
                self._studio_cudnn_benchmark_initial = initial
            try:
                entry._cudnn_benchmark_initial = None
            except Exception:
                pass

        def _restore_cudnn_benchmark_if_empty(self) -> None:
            if self._entries:
                return
            initial = self._studio_cudnn_benchmark_initial
            if initial is None:
                return
            self._studio_cudnn_benchmark_initial = None
            try:
                import torch

                if hasattr(getattr(torch, "backends", None), "cudnn"):
                    torch.backends.cudnn.benchmark = initial
            except Exception:
                pass

        def rebind(self, *, next_factory: Any, next_namespace: str, next_payload: dict[str, Any]) -> None:
            next_max, next_free, next_empty = _gpu_vram_probe(next_payload)
            self._factory = next_factory
            if next_namespace != self._studio_namespace:
                # Settings or device selection changed; release previous models cleanly.
                self.close()
                self._studio_namespace = next_namespace
            self.max_entries = next_max
            self._studio_free_vram = next_free
            self._studio_empty_cache = next_empty

        def has_multiple_entries(self) -> bool:
            return len(self._entries) > 1

        def shrink_to_single(self) -> bool:
            changed = len(self._entries) > 1 or (self.max_entries is None or self.max_entries > 1)
            self.max_entries = 1
            self.close()
            if callable(self._studio_empty_cache):
                self._studio_empty_cache()
            return changed

        def _evict_oldest(self) -> None:
            oldest = next(iter(self._entries))
            self._studio_identities.pop(oldest, None)
            self._pending_close = self._entries.pop(oldest)
            self._close_separator(self._pending_close)
            self._pending_close = None
            self._restore_cudnn_benchmark_if_empty()

        def get(self, **kwargs: Any) -> Any:
            if self._pending_close is not None:
                self._close_separator(self._pending_close)
                self._pending_close = None
            raw_key = self.key_for(**kwargs)
            key = f"{self._studio_namespace}:{raw_key}" if self._studio_namespace else raw_key
            if key in self._entries:
                identities = self._studio_identities.get(key, ())
                if all(_file_identity(path) == expected for path, expected in identities):
                    entry = self._entries.pop(key)
                    self._entries[key] = entry
                    return entry
                # Underlying weights or config changed on disk; reload cleanly.
                self._studio_identities.pop(key, None)
                stale = self._entries.pop(key)
                self._close_separator(stale)
                self._restore_cudnn_benchmark_if_empty()

            while self.max_entries is not None and len(self._entries) >= self.max_entries:
                self._evict_oldest()
            node_device = str(kwargs.get("device") or "").strip().lower() or None
            if self._entries and callable(self._studio_free_vram) and node_device != "cpu":
                target_device_index = _primary_device_index(node_device, kwargs.get("device_ids"))
                free_bytes = _query_free_vram(self._studio_free_vram, target_device_index)
                while self._entries and (free_bytes is None or free_bytes < self._studio_min_free_vram):
                    self._evict_oldest()
                    if callable(self._studio_empty_cache):
                        self._studio_empty_cache()
                    free_bytes = _query_free_vram(self._studio_free_vram, target_device_index)
            oom_retry = False
            try:
                entry = self._factory(**kwargs)
            except Exception as exc:
                if _is_oom_error(exc) and self._entries:
                    oom_retry = True
                else:
                    raise
            if oom_retry:
                # Retry only after leaving the except block so traceback frames release GPU tensors.
                self.max_entries = 1
                self.close()
                gc.collect()
                if callable(self._studio_empty_cache):
                    self._studio_empty_cache()
                entry = self._factory(**kwargs)
            self._capture_cudnn_benchmark_initial(entry)
            self._entries[key] = entry
            self._studio_identities[key] = _separator_file_identities(entry, kwargs)
            return entry

        def close(self) -> None:
            self._studio_identities.clear()
            super().close()
            self._restore_cudnn_benchmark_if_empty()

    return _StudioWorkflowSeparatorCache()


def release_cached_workflow_separators() -> None:
    global _PERSISTENT_WORKFLOW_CACHE
    cache = _PERSISTENT_WORKFLOW_CACHE
    _PERSISTENT_WORKFLOW_CACHE = None
    if cache is not None and not rocm_worker_poisoned():
        try:
            cache.close()
        except Exception:
            pass


def has_resident_accelerator_separators() -> bool:
    cache = _PERSISTENT_WORKFLOW_CACHE
    if cache is None:
        return False
    entries = getattr(cache, "_entries", None)
    if not entries:
        return False
    for separator in entries.values():
        device = getattr(separator, "device", None)
        if device is None or not str(device).strip().lower().startswith("cpu"):
            return True
    return False


def _acquire_workflow_separator_cache(
    payload: dict[str, Any],
    *,
    can_share: bool,
) -> tuple[Any, bool]:
    """Return (separator_cache, persisted). Does not import pymss.graph unless can_share is True."""
    global _PERSISTENT_WORKFLOW_CACHE
    if not can_share:
        if _PERSISTENT_WORKFLOW_CACHE is not None:
            release_cached_workflow_separators()
        return None, False
    graph = _workflow_graph()
    namespace = _workflow_cache_namespace(payload)
    if _keep_loaded_workflow_models():
        existing = _PERSISTENT_WORKFLOW_CACHE
        if existing is not None and hasattr(existing, "rebind"):
            existing.rebind(
                next_factory=_workflow_snapshot_factory(payload),
                next_namespace=namespace,
                next_payload=payload,
            )
            return existing, True
        release_cached_workflow_separators()
        cache = _create_workflow_separator_cache(graph, payload, namespace=namespace)
        _PERSISTENT_WORKFLOW_CACHE = cache
        return cache, True
    return _create_workflow_separator_cache(graph, payload, namespace=namespace), False


def _run_dag_parameters(run_dag_fn: Any) -> Any:
    global _RUN_DAG_PARAMS_CACHE
    cached = _RUN_DAG_PARAMS_CACHE
    if cached is not None and cached[0] is run_dag_fn:
        return cached[1]
    parameters = inspect.signature(run_dag_fn).parameters
    _RUN_DAG_PARAMS_CACHE = (run_dag_fn, parameters)
    return parameters


@contextmanager
def _separator_cache_scope(manager: Any):
    cache = manager.__enter__()
    try:
        yield cache
    except BaseException as error:
        if rocm_worker_poisoned() or not manager.__exit__(type(error), error, error.__traceback__):
            raise
    else:
        if not rocm_worker_poisoned():
            manager.__exit__(None, None, None)


@contextmanager
def _output_staging_dir(parent: Path, prefix: str):
    """Create a task-owned directory whose files can be published into ``parent``.

    ``tempfile`` directories carry a private ACL on Windows, and hard links and
    renames keep it on the published file. Recreating the directory lets it
    inherit the permissions of the output directory instead.
    """
    with tempfile.TemporaryDirectory(prefix=prefix, dir=parent) as name:
        path = Path(name)
        path.rmdir()
        path.mkdir()
        yield path


def _normalize_output_layout(value: Any) -> str:
    text = str(value or "").strip().lower()
    return text if text in ("folders", "flat") else "folders"


def _normalize_inputs(value: Any) -> dict[str, str]:
    """Payload `inputs`: mapping of runtime slot name -> file path (str).

    Comfy graphs with named load nodes send this instead of the legacy single
    `input` path. pymss 2.1.2 requires named inputs — no positional fallback.
    """
    if not isinstance(value, dict):
        return {}
    return {str(k).strip(): str(v).strip() for k, v in value.items() if str(k).strip() and str(v).strip()}


def _prepare_legacy_global_input(
    payload: dict[str, Any],
    input_path: str | None,
    inputs: dict[str, str] | None,
) -> tuple[dict[str, Any], dict[str, str]]:
    """Keep the pre-input-slot workflow contract working for global files.

    Older studio versions always supplied the selected file as ``input`` and
    stored ``input.wav`` (or an empty value) in load-node widgets.  Newer
    pymss runtimes require a named ``inputs`` mapping for those placeholders.
    Build that mapping at the worker boundary so existing workflows and the
    global input picker continue to use the selected file without rewriting
    their persisted definitions.
    """
    merged_inputs = dict(inputs or {})
    if not input_path:
        return payload, merged_inputs
    definition = payload.get("workflow")
    if not isinstance(definition, dict) or not isinstance(definition.get("nodes"), list):
        return payload, merged_inputs

    # Load-node bindings belong only to the current input.
    transient = copy.deepcopy(definition)
    for node in transient.get("nodes", []):
        if not isinstance(node, dict):
            continue
        node_type = str(node.get("type") or "").strip()
        widgets = node.get("widgets_values")
        if not isinstance(widgets, list):
            widgets = []
        if node_type in {"pymss_load_audio", "LoadAudio"}:
            # LiteGraph serializes an untouched optional widget as ``null``;
            # normalize it the same way pymss' node executor does instead of
            # turning it into the literal slot name "None".
            input_name = str((widgets[1] if len(widgets) > 1 else "") or "").strip()
            if input_name:
                # The global picker is authoritative after the input-slot UI
                # rollback, including for graphs saved with input_name.
                merged_inputs[input_name] = input_path
            else:
                widget_name = str((widgets[0] if widgets else "") or "").strip()
                if widget_name:
                    merged_inputs[widget_name] = input_path
                # pymss resolves an existing audio-widget path before looking
                # at the legacy inputs mapping. Replace it in the transient
                # graph as well, otherwise a graph saved with an embedded path
                # would silently ignore the file selected on the inference page.
                while len(widgets) <= 0:
                    widgets.append("")
                widgets[0] = input_path
            node["widgets_values"] = widgets
        elif node_type == "pymss_load_audio_batch":
            input_name = str((widgets[3] if len(widgets) > 3 else "") or "").strip()
            if input_name:
                merged_inputs[input_name] = input_path
            else:
                # Legacy batch nodes had only folder/recursive/sort widgets.
                # Give them a transient slot so the shared picker remains the
                # authoritative source instead of silently scanning a stale
                # folder (or an empty folder) from the saved graph.
                input_name = "__pymss_studio_global_input__"
                while len(widgets) <= 3:
                    widgets.append("")
                widgets[3] = input_name
                merged_inputs[input_name] = input_path
            node["widgets_values"] = widgets

    return {**payload, "workflow": transient}, merged_inputs


def _resolve_device(payload: dict[str, Any]) -> str | None:
    device = str(payload.get("device") or "").strip().lower()
    return device or None


def _apply_runtime_device(dag: Any, payload: dict[str, Any], *, simple: bool) -> None:
    """Normalize native widget values before resolving inherited adapters."""
    requested = _resolve_device(payload)
    inherited_ids = None
    for node in dag.nodes:
        node_type = node.type.removeprefix("pymss_").removesuffix("_list")
        if node_type not in {"mss_separate", "vr_separate", "custom_mss_separate"}:
            continue
        widgets = node.data["widgets_values"]
        custom = node_type == "custom_mss_separate"
        device_index, ids_index = (2, 3) if custom else (1, 4)
        device = "auto"
        if len(widgets) > device_index:
            device = str(widgets[device_index] or "").strip().lower() or "auto"
            widgets[device_index] = device
        node_ids = widgets[ids_index] if len(widgets) > ids_index else None
        if isinstance(node_ids, list):
            # pymss parses a comma-separated string. Preserve explicit order and GPU 0.
            node_ids = ",".join(map(str, node_ids))
            widgets[ids_index] = node_ids

        if requested in {None, "cpu", "mps", "mlx"} or device in {"cpu", "mps", "mlx"}:
            continue
        if requested != "auto" and device not in {"auto", requested}:
            continue
        # YAML compilation inserts "0". In a native graph it is an explicit selection.
        if not simple and node_ids is not None and str(node_ids).strip():
            continue
        if inherited_ids is None:
            from worker_infer import _normalize_device_ids

            inherited_ids = ",".join(map(str, _normalize_device_ids(payload.get("deviceIds"))))
        defaults = ["", "mel_band_roformer", "auto", "0"] if custom else ["", "auto", True, "modelscope", "0"]
        while len(widgets) <= ids_index:
            widgets.append(defaults[len(widgets)])
        widgets[device_index] = requested if device == "auto" else device
        widgets[ids_index] = inherited_ids


_PROGRESS_MIN_INTERVAL_SECONDS = 0.08


def _emit_progress(task_id: str, log_scope: Any = None) -> Any:
    """Forward native overall progress and display only audio-second counters."""
    last_payload: dict[str, Any] | None = None
    last_emit_at: float | None = None

    def cb(event: dict[str, Any]) -> None:
        nonlocal last_payload, last_emit_at
        raise_if_cancelled()
        if log_scope is not None:
            log_scope.track(event)
        fraction = float(event.get("overall_fraction") or 0)
        if not math.isfinite(fraction):
            fraction = 0
        payload: dict[str, Any] = {
            "stage": "separating", "message": event.get("message") or "Running workflow",
            "progress": 35 + int(min(1, max(0, fraction)) * 55),
        }
        if event.get("node_id") is not None:
            payload.update(nodeId=str(event["node_id"]), nodeType=event.get("node_type"),
                           nodeProgress=event.get("node_fraction"), overallFraction=fraction)
        for source, target in (("audio_index", "audioIndex"), ("audio_count", "audioCount"), ("unit", "unit")):
            if event.get(source) is not None:
                payload[target] = event[source]
        if event.get("unit") == "seconds" and event.get("done") is not None and event.get("total") is not None:
            payload.update(done=event["done"], total=event["total"])
        now = time.monotonic()
        if last_payload is not None and last_emit_at is not None:
            if payload == last_payload:
                return
            structural_change = any(
                payload.get(key) != last_payload.get(key)
                for key in ("message", "nodeId", "nodeType", "audioIndex", "audioCount", "unit")
            )
            done_val = event.get("done")
            total_val = event.get("total")
            try:
                done_boundary = (
                    done_val is not None
                    and total_val is not None
                    and float(total_val) > 0
                    and (float(done_val) <= 0 or float(done_val) >= float(total_val))
                )
            except (TypeError, ValueError):
                done_boundary = False
            boundary = fraction <= 0 or fraction >= 1 or done_boundary
            if not structural_change and not boundary and (now - last_emit_at) < _PROGRESS_MIN_INTERVAL_SECONDS:
                return
        last_payload = payload
        last_emit_at = now
        emit("task_progress", payload, task_id=task_id)

    return cb


def _emit_execution(task_id: str, log_scope: Any = None) -> Any:
    """Forward native lifecycle events without deriving state from progress."""
    def cb(event: dict[str, Any]) -> None:
        raise_if_cancelled()
        if log_scope is not None:
            log_scope.track(event)
        fields = {
            "event": "event", "version": "version", "node_id": "nodeId", "node_type": "nodeType",
            "node_fraction": "nodeProgress", "overall_fraction": "overallFraction",
            "node_index": "nodeIndex", "node_count": "nodeCount", "message": "message",
            "error_type": "errorType", "audio_index": "audioIndex", "audio_count": "audioCount",
            "done": "done", "total": "total", "unit": "unit",
        }
        emit("workflow_execution", {target: event[source] for source, target in fields.items() if source in event},
             task_id=task_id)

    return cb


def _prepare_workbench_outputs(dag: Any, targets: dict[str, str]) -> dict[str, str]:
    """Give each native save node a private destination without changing its filename logic."""
    import pymss.graph as graph
    next_link = max((link.link_id for node in dag.nodes for link in node.inputs
                     if link is not None and isinstance(link.link_id, int)), default=0) + 1
    dynamic_folders: dict[str, str] = {}
    for index, node in enumerate(list(dag.nodes)):
        if str(node.id) not in targets:
            continue
        folder = f"studio_save_{index}"
        widgets = list(node.data.get("widgets_values") or [])
        if node.type == "pymss_save_audio":
            # Older Studio graphs omitted the folder port as well as its widget.
            # Resolve named ports before introducing the runtime folder override.
            raw_inputs = (node.data.get("raw") or {}).get("inputs") or []
            names = [port.name for port in node.signature.inputs]
            if raw_inputs and names:
                aligned: list[Any] = [None] * max(len(names), len(node.inputs))
                for old_slot, link in enumerate(node.inputs):
                    if link is None:
                        continue
                    raw = raw_inputs[old_slot] if old_slot < len(raw_inputs) else {}
                    name = raw.get("name") if isinstance(raw, dict) else None
                    new_slot = names.index(name) if name in names else old_slot
                    link.target_slot = new_slot
                    aligned[new_slot] = link
                node.inputs = aligned
            if len(widgets) > 1 and str(widgets[1]).isdigit():
                widgets.insert(1, folder)
            else:
                while len(widgets) < 2:
                    widgets.append("")
                widgets[1] = folder
            if len(node.inputs) > 3:
                node.inputs[3] = None
        elif node.type in {"SaveAudio", "SaveAudioMP3", "SaveAudioOpus", "SaveAudioAdvanced"}:
            original = widgets[0] if widgets else "audio"
            if len(node.inputs) > 1 and node.inputs[1] is not None:
                dynamic_folders[str(node.id)] = folder
                previous = node.inputs[1]
                concat_id = f"studio:output-prefix:{node.id}"
                if any(str(item.id) == concat_id for item in dag.nodes):
                    raise RuntimeError("Workflow uses a reserved output helper id")
                dag.nodes.append(graph.DAGNode(
                    id=concat_id, type="StringConcatenate", inputs=[None, graph.DAGLink(
                        link_id=next_link, source_node_id=previous.source_node_id,
                        source_slot=previous.source_slot, target_node_id=concat_id, target_slot=1, type=graph.STRING,
                    ), None], data={"widgets_values": [folder + "/", "", ""]},
                ))
                node.inputs[1] = graph.DAGLink(
                    link_id=next_link + 1, source_node_id=concat_id, source_slot=0,
                    target_node_id=node.id, target_slot=1, type=graph.STRING,
                )
                next_link += 2
            else:
                while not widgets:
                    widgets.append("")
                widgets[0] = folder + "/" + str(original or "audio")
        else:
            from pymss.plugins import get_registry
            registered = get_registry().nodes.get(node.type)
            if registered and registered.source.startswith("plugin:") and node.signature.is_output_node:
                # Plugin output nodes already obey ctx.output_dir. Routing is
                # applied from their output records after execution.
                continue
            raise RuntimeError(f"Unsupported workbench output node: {node.type}")
        node.data["widgets_values"] = widgets
    return dynamic_folders


class WorkbenchPublishError(RuntimeError):
    def __init__(self, message: str, node_id: str, outputs: list[dict[str, Any]]):
        super().__init__(message)
        self.node_id = node_id
        self.outputs = outputs


def _emit_workflow_failure(task_id: str, exc: Exception, *, detail: str | None = None) -> int:
    explicit_detail = detail is not None
    if detail is None:
        detail = traceback.format_exc()
        if detail.strip() == "NoneType: None":
            detail = ""
    if isinstance(exc, (RocmInferenceError, RocmCompatibilityError)):
        if not explicit_detail and getattr(exc, "original_traceback", None):
            detail = f"{exc.original_traceback}\n{detail}" if detail else str(exc.original_traceback)
        return emit_error(exc.code, str(exc), detail, task_id=task_id,
                          extra={"workerRestartRequired": rocm_worker_poisoned(), "outputPolicy": "preserve_completed"})
    if isinstance(exc, WorkbenchPublishError):
        return emit_error("WORKFLOW_RUN_FAILED", str(exc), detail, task_id=task_id,
                          extra={"nodeId": exc.node_id, "outputs": exc.outputs})
    return emit_error("WORKFLOW_RUN_FAILED", str(exc), detail, task_id=task_id)


def _publish_workbench_outputs(saved_paths: list[str], records: list[Any | None],
                               metadata: list[dict[str, str]], targets: dict[str, str], root: Path,
                               dynamic_folders: dict[str, str] | None = None,
                               next_output_indices: dict[Path, int] | None = None) -> list[str]:
    if len(records) != len(saved_paths) or any(record is None for record in records):
        raise RuntimeError("Workflow output records are required for node directory routing")
    names = {item["node_id"]: item.get("filename", "") for item in metadata}
    resolved_root = root.resolve()
    sources = [Path(path).resolve() for path in saved_paths]
    if len(set(sources)) != len(sources) or any(not source.is_relative_to(resolved_root) or not source.is_file() for source in sources):
        raise RuntimeError("Workflow returned an invalid or duplicate private output")
    destinations = []
    for record in records:
        node_id = str(record.node_id)
        directory = targets.get(node_id)
        if not directory:
            raise RuntimeError(f"Missing output binding for node: {node_id}")
        destinations.append(Path(_normalize_output_dir(directory)))
    finalized = []
    published: list[dict[str, Any]] = []
    for source, record, target in zip(sources, records, destinations):
        staging_folder = (dynamic_folders or {}).get(str(record.node_id))
        if staging_folder and source.parent.name.startswith(staging_folder + "_"):
            relative_folder = source.parent.name[len(staging_folder) + 1:]
            if relative_folder and relative_folder not in {".", ".."}:
                target = target / relative_folder
        filename = names.get(str(record.node_id)) or source.name
        try:
            files = _finalize_simple_output_paths(
                [str(source)], [{"filename": filename}], target, source_root=root, next_output_indices=next_output_indices,
            )
        except Exception as exc:
            raise WorkbenchPublishError(str(exc), str(record.node_id), published) from exc
        finalized.extend(files)
        published.extend({"nodeId": str(record.node_id), "path": path, "stem": record.stem or Path(path).stem} for path in files)
    return finalized


def _workflow_task_output_dir(output_dir: str, input_path: str, output_layout: str) -> Path:
    return Path(output_dir) / Path(input_path).stem if output_layout == "folders" else Path(output_dir)


def _workflow_output_stem(path: str, input_path: str | None = None) -> str:
    """Return the shared display stem used by single-separation results.

    ``pymss.graph.run_dag`` returns saved file paths, and older graph
    versions did not include a ``stem`` field in the task payload.  Depending
    on the graph/save-node configuration, the filename may include the input
    basename (for example ``song_vocals.wav``).  Strip that stable prefix so
    advanced-workflow outputs use the same labels as regular separation.
    """
    raw_path = str(path or "").strip()
    file_name = raw_path.replace("\\", "/").rsplit("/", 1)[-1]
    stem = Path(file_name).stem.strip()
    input_file_name = str(input_path or "").strip().replace("\\", "/").rsplit("/", 1)[-1]
    input_stem = Path(input_file_name).stem.strip()
    prefix = f"{input_stem}_"
    if input_stem and stem.casefold().startswith(prefix.casefold()):
        stem = stem[len(prefix):].strip()
    return stem or file_name or "output"


_SIMPLE_FILENAME_TOKENS = re.compile(r"%([A-Za-z_][A-Za-z0-9_]*)%")
_AUDIO_SUFFIX = re.compile(r"\.(?:wav|flac|mp3|m4a)$", re.IGNORECASE)
_INVALID_FILENAME_CHARS = re.compile(r'[\x00-\x1f<>:"/\\|?*]+')
_WINDOWS_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{index}" for index in range(1, 10)),
    *(f"LPT{index}" for index in range(1, 10)),
}


def _simple_output_names(definition: dict[str, Any]) -> bool:
    """Return whether a simple definition uses Studio filename behavior."""
    studio = definition.get("studio")
    if isinstance(studio, dict) and studio.get("editor") == "simple":
        return True
    steps = definition.get("steps")
    return isinstance(steps, list) and any(
        isinstance(step, dict)
        and isinstance(step.get("output_names"), dict)
        and bool(step.get("output_names"))
        for step in steps
    )


def _prepare_simple_runtime_definition(definition: dict[str, Any]) -> dict[str, Any]:
    """Make Studio's file-oriented save settings explicit for pymss.

    pymss YAML treats ``save`` values as subdirectory names. The simple editor
    stores those entries as ``Default`` and keeps user-facing filename
    templates in ``output_names``. For definitions created by the new editor,
    force the default directory and apply the workflow output format to every
    save node; imported YAML without this metadata keeps its original behavior.
    """
    studio = definition.get("studio")
    uses_studio_editor = isinstance(studio, dict) and studio.get("editor") == "simple"
    has_output_names = _simple_output_names(definition)
    has_ensembles = isinstance(definition.get("ensembles"), list) and bool(definition.get("ensembles"))
    has_legacy_intermediate_policy = "save_intermediate" in definition
    transient = copy.deepcopy(definition)
    if not has_output_names and not has_ensembles and "studio" not in definition and not has_legacy_intermediate_policy:
        return transient
    # ``studio`` is editor-only metadata and is not part of pymss' YAML
    # schema. Keep it in the persisted Studio record, but never pass it to
    # the runtime parser.
    transient.pop("studio", None)
    # ``ensembles`` is a Studio simple-workflow extension. The worker compiles
    # it into DAG nodes after pymss has parsed the native linear YAML subset.
    transient.pop("ensembles", None)
    raw_ensembles = definition.get("ensembles")
    ensemble_outputs = {
        f"{str(ensemble.get('id') or '').strip()}.{str(ensemble.get('output_stem') or '').strip()}".casefold()
        for ensemble in (raw_ensembles if isinstance(raw_ensembles, list) else [])
        if isinstance(ensemble, dict)
        and str(ensemble.get("id") or "").strip()
        and str(ensemble.get("output_stem") or "").strip()
    }
    # pymss' native YAML compiler does not know about Studio Ensemble records.
    # Give downstream steps a valid temporary input, then reconnect their slot
    # to the generated Ensemble node in _apply_simple_ensembles.
    for step in transient.get("steps", []):
        if not isinstance(step, dict):
            continue
        input_ref = str(step.get("input") or "").strip().casefold()
        if input_ref in ensemble_outputs:
            step["input"] = "input"
    # Saving is controlled solely by explicit save-node links. Older
    # definitions may still carry the retired global switch; ignore it.
    transient.pop("save_intermediate", None)
    if not has_output_names:
        return transient
    defaults = transient.get("defaults")
    output_format = "wav"
    if isinstance(defaults, dict):
        output_format = str(defaults.get("output_format") or "wav").strip().lower() or "wav"
    for step in transient.get("steps", []):
        if not isinstance(step, dict):
            continue
        if uses_studio_editor:
            if not isinstance(step.get("output_names"), dict):
                step["output_names"] = {}
        elif not isinstance(step.get("output_names"), dict) or not step.get("output_names"):
            continue
        save = step.get("save")
        if isinstance(save, dict):
            step["save"] = {str(stem): ("Default" if target not in (None, False, "") else target)
                             for stem, target in save.items()}
        if not str(step.get("output_format") or "").strip():
            step["output_format"] = output_format
    return transient


def _apply_simple_output_bit_depth(dag: Any, defaults: dict[str, Any]) -> None:
    """Apply workflow preferences to generated save nodes, which own bit depth."""
    options = {"wav": ("FLOAT", "PCM_24", "PCM_16"), "flac": ("PCM_24", "PCM_16")}
    bit_depths = {fmt: defaults[f"{fmt}_bit_depth"] for fmt in options if f"{fmt}_bit_depth" in defaults}
    if not bit_depths:
        return
    for fmt, value in bit_depths.items():
        if value not in options[fmt]:
            raise ValueError(f"Invalid defaults.{fmt}_bit_depth. Expected one of: {', '.join(options[fmt])}.")
    for node in dag.nodes:
        if node.type != "pymss_save_audio":
            continue
        widgets = node.data["widgets_values"]
        fmt = str(widgets[0]).lower()
        if fmt in bit_depths:
            # The two kernel layouts differ by the output-folder widget.
            wav_index = 2 if str(widgets[1]).isdigit() else 3
            widgets[wav_index + (fmt == "flac")] = bit_depths[fmt]


def _normalize_simple_output_formats(definition: dict[str, Any]) -> None:
    steps = definition.get("steps")
    sections = [definition.get("defaults"), *(steps if isinstance(steps, list) else [])]
    for section in sections:
        if isinstance(section, dict) and isinstance(section.get("output_format"), str):
            section["output_format"] = section["output_format"].strip().lower()


def _render_simple_filename(template: Any, *, input_path: str, stem: str, model: str,
                            step_id: str, index: int, output_format: str) -> str:
    """Render and sanitize a Studio simple-workflow filename template."""
    value = str(template or "%filename%_%stem%_%model%").strip()
    value = _AUDIO_SUFFIX.sub("", value)
    input_stem = Path(input_path).stem if input_path else "audio"
    model_stem = Path(model).stem if model else "model"
    replacements = {
        "filename": input_stem,
        "track": input_stem,
        "stem": stem,
        "model": model_stem,
        "step": step_id,
        "index": str(index),
    }
    value = _SIMPLE_FILENAME_TOKENS.sub(lambda match: replacements.get(match.group(1).lower(), match.group(0)), value)
    # Keep Unicode (including Chinese input names) while removing path
    # separators, control characters and Windows-reserved device names. The
    # pymss graph sanitizer is intentionally ASCII-only, so using it here would
    # turn `小蓝背心 - 灯火通明` into the broken `-__` prefix seen by users.
    safe = _INVALID_FILENAME_CHARS.sub("_", value).strip(" .") or stem or "audio"
    if safe.upper().split(".", 1)[0] in _WINDOWS_RESERVED_NAMES:
        safe = f"_{safe}"
    return f"{safe or stem or 'audio'}.{output_format}"


def _reserve_simple_filename(filename: str, reserved_names: set[str]) -> str:
    """Disambiguate saves within one private DAG. Publication handles on-disk collisions."""
    candidate = Path(filename)
    name = filename
    index = 1
    while name.casefold() in reserved_names:
        index += 1
        name = f"{candidate.stem}_{index}{candidate.suffix}"
    reserved_names.add(name.casefold())
    return name


def _workflow_batch(value: Any, label: str) -> int | str | None:
    """Normalize a batch widget before older graph runtimes cast it with int()."""
    if value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text or text.lower() == "default":
            return ""
        if re.fullmatch(r"[+]?[0-9]+(?:\.0*)?", text):
            value = int(text.partition(".")[0])
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if type(value) is not int or value < 1:
        raise RuntimeError(f"{label} batch_size must be 'Default' or a positive integer")
    return value


def _simple_inference_params(workflow: Any) -> dict[str, dict[str, Any]]:
    """Validate known parameter domains before the SDK converts numeric values."""
    integer_minimums = {"window_size": 1, "aggression": 0,
                        "overlap_size": 0, "chunk_size": 0}
    boolean_fields = {"standardize", "normalize", "enable_tta", "enable_post_process", "high_end_process"}
    defaults = workflow.defaults.get("inference_params") or {}
    result = {}
    for step in workflow.steps:
        params = {**defaults, **step.inference_params}
        if "batch_size" in params:
            # The 2.4.1 compiler only reads step values.
            batch = _workflow_batch(params["batch_size"], f"Step {step.id}")
            step.inference_params["batch_size"] = params["batch_size"] = batch
        for key, minimum in integer_minimums.items():
            value = params.get(key)
            if value is None:
                continue
            if key in {"overlap_size", "chunk_size"} and isinstance(value, str) and value.strip().lower() == "default":
                continue
            if (isinstance(value, bool) or not isinstance(value, (int, float))
                    or not math.isfinite(value) or value < minimum or int(value) != value):
                raise RuntimeError(f"Step {step.id} {key} must be an integer >= {minimum}")
        threshold = params.get("post_process_threshold")
        if threshold is not None and (isinstance(threshold, bool) or not isinstance(threshold, (int, float))
                                      or not math.isfinite(threshold) or not 0 <= threshold <= 1):
            raise RuntimeError(f"Step {step.id} post_process_threshold must be between 0 and 1")
        for key in boolean_fields:
            if params.get(key) is not None and not isinstance(params[key], bool):
                raise RuntimeError(f"Step {step.id} {key} must be a boolean")
        result[step.id] = params
    return result


def _apply_simple_inference_params(dag: Any, params_by_step: dict[str, dict[str, Any]]) -> None:
    """Adapt unset MSS sizes and preserve explicit VR zeros at the SDK boundary."""
    import pymss.graph as graph

    nodes = {str(node.id): node for node in dag.nodes}
    for step_id, params in params_by_step.items():
        node = nodes.get(f"params:{step_id}")
        if node is None:
            continue
        if node.type == "pymss_mss_params":
            widgets = node.data["widgets_values"]
            for key, index in (("overlap_size", 1), ("chunk_size", 2)):
                if params.get(key) == 0:
                    widgets[index] = "Default"
            continue
        if node.type != "pymss_vr_params":
            continue
        zeros = {
            key: (0 if key == "aggression" else 0.0)
            for key in ("aggression", "post_process_threshold")
            if isinstance(params.get(key), (int, float))
            and not isinstance(params[key], bool)
            and params[key] == 0
        }
        if not zeros:
            continue
        node_type = "studio_vr_params"
        try:
            graph.get_node_type(node_type)
        except graph.UnknownNodeError:
            native = graph.get_node_type("pymss_vr_params")

            def execute(ctx: Any, inputs: dict[str, Any]) -> Any:
                result = native.execute(ctx, inputs)
                artifact = result.outputs[0]
                if not isinstance(artifact, graph.ParamsArtifact) or artifact.params_type != "vr":
                    raise RuntimeError("VR parameter node returned an incompatible artifact")
                artifact.params.update(ctx.nodes_by_id[ctx.current_node_id].data["studio_zero_params"])
                return result

            graph.register_node(node_type, signature=native.signature, execute=execute)
        node.type = node_type
        node.data["studio_zero_params"] = zeros


def _apply_simple_output_names(dag: Any, definition: dict[str, Any], *, input_path: str,
                               output_format: str,
                               reserved_names: set[str] | None = None,
                               start_index: int = 0,
                               apply_names: bool = True) -> list[dict[str, str]]:
    """Collect simple saves and optionally wire Studio filename constants.

    Each record carries the save-node ID so execution order cannot change its
    logical stem or filename. Native/legacy saves without ``output_names`` still
    reserve their root filenames before processing outputs choose their names.
    """
    import pymss.graph as graph

    steps = definition.get("steps")
    if not isinstance(steps, list):
        return []
    next_link_id = max(
        (int(link.link_id) for node in dag.nodes for link in node.inputs
         if link is not None and isinstance(link.link_id, int)),
        default=0,
    ) + 1
    output_index = start_index
    reserved_names = reserved_names if reserved_names is not None else set()
    output_metadata: list[dict[str, str]] = []
    for step in steps:
        if not isinstance(step, dict):
            continue
        step_id = str(step.get("id") or "").strip()
        save = step.get("save")
        names = step.get("output_names")
        if not step_id or not isinstance(save, dict):
            continue
        model = str(step.get("model") or "").strip()
        step_output_format = str(step.get("output_format") or output_format).strip().lower() or output_format
        for stem, target in save.items():
            if target in (None, False, ""):
                continue
            stem_name = str(stem).strip()
            if not stem_name:
                continue
            node_id = f"save:{step_id}:{stem_name}"
            save_node = next((node for node in dag.nodes if str(node.id) == node_id), None)
            if save_node is None:
                continue
            metadata = {"node_id": node_id, "stem": stem_name, "filename": ""}
            output_metadata.append(metadata)
            output_index += 1
            if not apply_names or not isinstance(names, dict):
                if str(target or "").strip().lower() == "default":
                    native_filename = _render_simple_filename(
                        "%stem%",
                        input_path=input_path,
                        stem=stem_name,
                        model=model,
                        step_id=step_id,
                        index=output_index,
                        output_format=step_output_format,
                    )
                    _reserve_simple_filename(native_filename, reserved_names)
                continue
            hint = names.get(stem_name)
            if hint is None:
                hint = next((value for key, value in names.items() if str(key).lower() == stem_name.lower()), None)
            filename = _render_simple_filename(
                hint,
                input_path=input_path,
                stem=stem_name,
                model=model,
                step_id=step_id,
                index=output_index,
                output_format=step_output_format,
            )
            filename = _reserve_simple_filename(filename, reserved_names)
            metadata["filename"] = filename
            # Preserve Unicode names when passing the filename hint to pymss.
            filename_hint = Path(filename).stem
            constant_id = f"studio:filename:{step_id}:{stem_name}"
            # The compiler emits eight slots for pymss_save_audio. Slot 1 is the
            # filename STRING input; keeping the remaining widgets untouched
            # preserves sample-rate and codec settings.
            while len(save_node.inputs) <= 1:
                save_node.inputs.append(None)
            save_node.inputs[1] = graph.DAGLink(
                link_id=next_link_id,
                source_node_id=constant_id,
                source_slot=0,
                target_node_id=save_node.id,
                target_slot=1,
                type=graph.STRING,
            )
            next_link_id += 1
            if not any(node.id == constant_id for node in dag.nodes):
                dag.nodes.append(graph.DAGNode(
                    id=constant_id,
                    type="StringConstant",
                    inputs=[],
                    # pymss_save_audio appends the selected codec extension.
                    data={"widgets_values": [filename_hint]},
                    title=constant_id,
                ))
    return output_metadata


_SIMPLE_ENSEMBLE_ALGORITHMS = {
    "avg_wave", "median_wave", "min_wave", "max_wave",
    "avg_fft", "median_fft", "min_fft", "max_fft",
}
_SIMPLE_AUDIO_OPERATIONS = {"sum", "subtract", "invert"}


def _validate_simple_audio_dependencies(steps: list[Any], extensions: list[Any]) -> None:
    """Reject cycles and extension forward references through separation steps."""
    sources: dict[str, tuple[str, list[str]]] = {"input": ("input", [])}
    extension_indices: dict[str, int] = {}
    for step in steps:
        if not isinstance(step, dict) or not isinstance(step.get("stems"), list):
            continue
        step_id = str(step.get("id") or "").strip()
        for stem in step["stems"]:
            ref = f"{step_id}.{str(stem or '').strip()}".casefold()
            sources[ref] = (f"step:{step_id}", [str(step.get("input") or "input").strip().casefold()])
    for index, extension in enumerate(extensions):
        if not isinstance(extension, dict):
            continue
        extension_id = str(extension.get("id") or f"ensemble{index + 1}").strip()
        output_stem = str(extension.get("output_stem") or "").strip()
        key = f"extension:{extension_id.casefold()}"
        ref = f"{extension_id}.{output_stem}".casefold()
        if key in extension_indices or ref in sources:
            raise RuntimeError(f"Duplicate Ensemble id or output: {extension_id}")
        extension_indices[key] = index
        inputs = extension.get("inputs")
        sources[ref] = (key, [
            str(item.get("source") or "").strip().casefold()
            for item in (inputs if isinstance(inputs, list) else [])
            if isinstance(item, dict)
        ])

    resolved: dict[str, set[int]] = {}
    visiting: set[str] = set()

    def dependencies(ref: str) -> set[int]:
        source = sources.get(ref)
        if source is None:
            raise RuntimeError(f"Simple workflow references unknown output: {ref}")
        key, refs = source
        if key in visiting:
            raise RuntimeError(f"Simple workflow dependency cycle involving: {ref}")
        if key in resolved:
            return resolved[key]
        visiting.add(key)
        indices = {extension_indices[key]} if key in extension_indices else set()
        for upstream in refs:
            indices.update(dependencies(upstream))
        visiting.remove(key)
        resolved[key] = indices
        return indices

    for index, extension in enumerate(extensions):
        if not isinstance(extension, dict) or not isinstance(extension.get("inputs"), list):
            continue
        for item in extension["inputs"]:
            if not isinstance(item, dict):
                continue
            ref = str(item.get("source") or "").strip().casefold()
            if any(upstream >= index for upstream in dependencies(ref)):
                raise RuntimeError(f"Ensemble {extension.get('id') or index + 1} has a forward reference: {ref}")


def _apply_simple_ensembles(dag: Any, definition: dict[str, Any], *, input_path: str,
                            output_format: str,
                            reserved_names: set[str] | None = None,
                            start_index: int = 0) -> list[dict[str, str]]:
    """Compile simple Ensemble and audio-operation records into native nodes."""
    import pymss.graph as graph

    raw_ensembles = definition.get("ensembles")
    if not isinstance(raw_ensembles, list) or not raw_ensembles:
        return []
    steps = definition.get("steps")
    if not isinstance(steps, list):
        raise RuntimeError("Simple workflow steps are required for Ensemble")
    _validate_simple_audio_dependencies(steps, raw_ensembles)

    produced: dict[str, tuple[str, int]] = {"input": ("input", 0)}
    for step in steps:
        if not isinstance(step, dict):
            continue
        step_id = str(step.get("id") or "").strip()
        stems = step.get("stems")
        if not step_id or not isinstance(stems, list):
            continue
        for stem_index, stem in enumerate(stems):
            stem_name = str(stem or "").strip()
            if stem_name:
                produced[f"{step_id}.{stem_name}".casefold()] = (f"step:{step_id}", stem_index * 2)

    next_link_id = max(
        (int(link.link_id) for node in dag.nodes for link in node.inputs
         if link is not None and isinstance(link.link_id, int)),
        default=0,
    ) + 1
    reserved_names = reserved_names if reserved_names is not None else set()
    output_index = start_index
    output_metadata: list[dict[str, str]] = []
    used_ids = {str(node.id) for node in dag.nodes}
    ensemble_outputs: dict[str, tuple[str, int]] = {}

    def audio_links(sources: list[tuple[str, int]], target_id: str) -> list[Any]:
        nonlocal next_link_id
        links = [graph.DAGLink(
            link_id=next_link_id + slot,
            source_node_id=source_id,
            source_slot=source_slot,
            target_node_id=target_id,
            target_slot=slot,
            type=graph.AUDIO,
        ) for slot, (source_id, source_slot) in enumerate(sources)]
        next_link_id += len(links)
        return links

    for ensemble_index, raw in enumerate(raw_ensembles, 1):
        if not isinstance(raw, dict):
            raise RuntimeError(f"Ensemble {ensemble_index} is invalid")
        ensemble_id = str(raw.get("id") or f"ensemble{ensemble_index}").strip()
        output_stem = str(raw.get("output_stem") or "").strip()
        algorithm = str(raw.get("algorithm") or "avg_wave").strip()
        raw_inputs = raw.get("inputs")
        if not ensemble_id or not output_stem:
            raise RuntimeError(f"Ensemble {ensemble_index} requires an id and output stem")
        if algorithm not in _SIMPLE_ENSEMBLE_ALGORITHMS | _SIMPLE_AUDIO_OPERATIONS:
            raise RuntimeError(f"Unsupported Ensemble algorithm: {algorithm}")
        expected_count = 1 if algorithm == "invert" else 2 if algorithm == "subtract" else None
        if expected_count is not None and (not isinstance(raw_inputs, list) or len(raw_inputs) != expected_count):
            raise RuntimeError(f"Audio {algorithm} {ensemble_id} requires exactly {expected_count} inputs")
        if expected_count is None and (not isinstance(raw_inputs, list) or not 2 <= len(raw_inputs) <= 10):
            raise RuntimeError(f"Ensemble {ensemble_id} requires 2 to 10 inputs")

        node_id = f"studio:ensemble:{ensemble_id}"
        if node_id in used_ids:
            raise RuntimeError(f"Duplicate Ensemble id: {ensemble_id}")
        used_ids.add(node_id)
        sources: list[tuple[str, int]] = []
        weights: list[float] = []
        source_refs: set[str] = set()
        for input_index, value in enumerate(raw_inputs):
            if not isinstance(value, dict):
                raise RuntimeError(f"Ensemble {ensemble_id} input {input_index + 1} is invalid")
            source_ref = str(value.get("source") or "").strip()
            produced_source = produced.get(source_ref.casefold())
            if produced_source is None:
                raise RuntimeError(f"Ensemble {ensemble_id} references unknown output: {source_ref}")
            if source_ref.casefold() in source_refs:
                raise RuntimeError(f"Ensemble {ensemble_id} uses the same output more than once: {source_ref}")
            source_refs.add(source_ref.casefold())
            try:
                weight = float(value.get("weight", 1))
            except (TypeError, ValueError) as exc:
                raise RuntimeError(f"Ensemble {ensemble_id} input weight is invalid") from exc
            if not math.isfinite(weight) or weight <= 0:
                raise RuntimeError(
                    f"Ensemble {ensemble_id} input weight must be finite and greater than zero"
                )
            if algorithm in _SIMPLE_AUDIO_OPERATIONS and weight != 1:
                raise RuntimeError(f"Audio {algorithm} {ensemble_id} input weight must be 1")
            weights.append(weight)
            sources.append(produced_source)

        if algorithm == "invert":
            dag.nodes.append(graph.DAGNode(
                id=node_id,
                type="pymss_audio_invert_phase",
                inputs=audio_links(sources, node_id),
                data={},
                title=ensemble_id,
            ))
        elif algorithm in {"sum", "subtract"}:
            # Native AudioMerge retains A's duration and aligns sample rates and
            # channels. Disable peak protection on every intermediate merge so
            # adding stems and subtracting vocals preserve their original gain.
            previous = sources[0]
            for merge_index in range(1, len(sources)):
                merge_id = node_id if merge_index == len(sources) - 1 else f"{node_id}:mix:{merge_index}"
                if merge_id != node_id:
                    if merge_id in used_ids:
                        raise RuntimeError(f"Duplicate audio operation node id: {merge_id}")
                    used_ids.add(merge_id)
                dag.nodes.append(graph.DAGNode(
                    id=merge_id,
                    type="AudioMerge",
                    inputs=audio_links([previous, sources[merge_index]], merge_id),
                    data={"widgets_values": ["subtract" if algorithm == "subtract" else "add", False]},
                    title=ensemble_id,
                ))
                previous = (merge_id, 0)
        else:
            dag.nodes.append(graph.DAGNode(
                id=node_id,
                type="pymss_audio_ensemble",
                inputs=audio_links(sources, node_id),
                data={"widgets_values": [len(sources), algorithm, *weights]},
                title=ensemble_id,
            ))
        output_ref = f"{ensemble_id}.{output_stem}".casefold()
        produced[output_ref] = (node_id, 0)
        ensemble_outputs[output_ref] = (node_id, 0)

        save_target = raw.get("save")
        if save_target in (None, False, ""):
            continue
        save_id = f"studio:ensemble-save:{ensemble_id}"
        audio_link = graph.DAGLink(
            link_id=next_link_id,
            source_node_id=node_id,
            source_slot=0,
            target_node_id=save_id,
            target_slot=0,
            type=graph.AUDIO,
        )
        next_link_id += 1
        save_inputs: list[Any] = [audio_link, None, None, None, None, None, None, None]

        output_index += 1
        filename_template = raw.get("output_name")
        if algorithm in _SIMPLE_AUDIO_OPERATIONS and not str(filename_template or "").strip():
            filename_template = "%filename%_%stem%_%step%"
        filename = _render_simple_filename(
            filename_template,
            input_path=input_path,
            stem=output_stem,
            model={"sum": "AudioSum", "subtract": "AudioSubtract", "invert": "AudioInvert"}.get(algorithm, "Ensemble"),
            step_id=ensemble_id,
            index=output_index,
            output_format=output_format,
        )
        filename = _reserve_simple_filename(filename, reserved_names)
        output_metadata.append({"node_id": save_id, "stem": output_stem, "filename": filename})
        constant_id = f"studio:ensemble-filename:{ensemble_id}"
        save_inputs[1] = graph.DAGLink(
            link_id=next_link_id,
            source_node_id=constant_id,
            source_slot=0,
            target_node_id=save_id,
            target_slot=1,
            type=graph.STRING,
        )
        next_link_id += 1
        dag.nodes.append(graph.DAGNode(
            id=constant_id,
            type="StringConstant",
            inputs=[],
            data={"widgets_values": [Path(filename).stem]},
            title=constant_id,
        ))
        dag.nodes.append(graph.DAGNode(
            id=save_id,
            type="pymss_save_audio",
            inputs=save_inputs,
            data={"widgets_values": [output_format, "Default", "44100", "FLOAT", "PCM_24", "320k"]},
            title=save_id,
        ))

    for step in steps:
        if not isinstance(step, dict):
            continue
        source_ref = str(step.get("input") or "").strip().casefold()
        produced_source = ensemble_outputs.get(source_ref)
        if produced_source is None:
            continue
        step_id = str(step.get("id") or "").strip()
        target_node_id = f"step:{step_id}"
        target_node = next((node for node in dag.nodes if str(node.id) == target_node_id), None)
        if target_node is None:
            raise RuntimeError(f"Ensemble output target step is missing: {step_id}")
        if not isinstance(target_node.inputs, list):
            target_node.inputs = list(target_node.inputs or [])
        while len(target_node.inputs) <= 0:
            target_node.inputs.append(None)
        source_node_id, source_slot = produced_source
        target_node.inputs[0] = graph.DAGLink(
            link_id=next_link_id,
            source_node_id=source_node_id,
            source_slot=source_slot,
            target_node_id=target_node_id,
            target_slot=0,
            type=graph.AUDIO,
        )
        next_link_id += 1

    return output_metadata


def _match_simple_output_metadata(output_records: list[Any | None],
                                  output_metadata: list[dict[str, str]]) -> list[dict[str, str]]:
    """Associate completed files with their declared save nodes before publishing."""
    by_node: dict[str, dict[str, str]] = {}
    for metadata in output_metadata:
        node_id = metadata["node_id"]
        if node_id in by_node:
            raise RuntimeError(f"Duplicate workflow save metadata: {node_id}")
        by_node[node_id] = metadata
    matched = []
    completed: set[str] = set()
    for record in output_records:
        node_id = str(getattr(record, "node_id", "") or "")
        if not node_id:
            raise RuntimeError("Workflow runtime did not provide save-node identities; update the runtime core")
        if node_id not in by_node:
            raise RuntimeError(f"Workflow returned an undeclared save output: {node_id}")
        matched.append(by_node[node_id])
        completed.add(node_id)
    if completed != set(by_node):
        raise RuntimeError("Workflow did not produce all requested save outputs")
    return matched


def _finalize_simple_output_paths(
    saved_paths: list[str],
    output_metadata: list[dict[str, str]],
    output_dir: Path,
    *,
    source_root: Path | None = None,
    next_output_indices: dict[Path, int] | None = None,
) -> list[str]:
    """Publish graph outputs without overwriting files from concurrent tasks.

    Workflows run inside a task-owned directory.  Each completed file
    is hard-linked into the final directory, which makes claiming the target
    name atomic while avoiding a second copy of large audio files.  Filesystems
    without hard-link support fall back to an exclusive-create copy.  Legacy
    save folders are preserved when Studio filename metadata is unavailable.
    """

    def publish(source: Path, preferred: Path) -> Path:
        preferred.parent.mkdir(parents=True, exist_ok=True)
        if source == preferred:
            return source
        from worker_infer import _output_path_candidates

        # The batch cursor is only a hint. Claim each name atomically across workers.
        start = next_output_indices.get(preferred, 1) if next_output_indices is not None else 1
        for index, target in enumerate(_output_path_candidates(preferred, start), start):
            try:
                os.link(source, target)
            except FileExistsError:
                continue
            except OSError:
                # Some removable/network filesystems do not support hard
                # links.  ``xb`` still claims the name atomically, so another
                # worker cannot open the same destination concurrently.
                try:
                    writer = target.open("xb")
                except FileExistsError:
                    continue
                try:
                    with writer, source.open("rb") as reader:
                        shutil.copyfileobj(reader, writer, length=1024 * 1024)
                except Exception:
                    writer.close()
                    target.unlink(missing_ok=True)
                    raise
            try:
                source.unlink(missing_ok=True)
            except OSError:
                # The published target is already complete. The enclosing
                # TemporaryDirectory will retry removal of the private source.
                pass
            if next_output_indices is not None:
                next_output_indices[preferred] = index + 1
            return target
        raise FileExistsError(f"Failed to reserve a unique workflow output filename: {preferred}")

    sources = [Path(value) for value in saved_paths]
    resolved_root = source_root.resolve() if source_root is not None else None
    seen_sources: set[Path] = set()
    relative_paths: list[Path] = []
    for source in sources:
        resolved_source = source.resolve()
        if resolved_source in seen_sources:
            raise RuntimeError("Workflow returned the same output file more than once")
        seen_sources.add(resolved_source)
        if not source.is_file():
            raise RuntimeError(f"Workflow output is missing: {source}")
        if resolved_root is not None:
            try:
                relative_paths.append(resolved_source.relative_to(resolved_root))
            except ValueError as exc:
                raise RuntimeError("Workflow output is outside its task directory") from exc

    finalized: list[str] = []
    for index, source in enumerate(sources):
        metadata = output_metadata[index] if index < len(output_metadata) else {}
        filename = str(metadata.get("filename") or "").strip()
        if filename:
            candidate = output_dir / filename
        elif source_root is not None:
            candidate = output_dir / relative_paths[index]
        else:
            finalized.append(saved_paths[index])
            continue
        finalized.append(str(publish(source, candidate)))
    return finalized


def _ensemble_output_stem(definition: Any) -> str | None:
    """Only Studio-generated ensemble graphs use the separation naming policy."""
    if not isinstance(definition, dict) or not isinstance(definition.get("nodes"), list):
        return None
    extra = definition.get("extra")
    if not isinstance(extra, dict) or "studioEnsemble" not in extra:
        return None
    ensemble = extra["studioEnsemble"]
    stem = ensemble.get("outputStem") if isinstance(ensemble, dict) else None
    if not isinstance(stem, str) or not stem.strip():
        raise RuntimeError("Ensemble output stem is required")
    return stem.strip()


def _finalize_ensemble_output(saved: Any, *, payload: dict[str, Any], input_path: str,
                              stem: str, output_dir: Path, temporary_dir: Path,
                              started_at: datetime, next_output_indices: dict[Path, int] | None = None) -> dict[str, Any]:
    from worker_infer import _claim_output_path, _fit_windows_path, _normalize_output_naming, _replace_output_tokens
    from worker_protocol import _as_int

    paths = [Path(path) for path in saved if path is not None and str(path).strip()]
    if len(paths) != 1:
        raise RuntimeError("Ensemble must produce exactly one audio output")
    source = paths[0]
    if not source.is_file() or not source.resolve().is_relative_to(temporary_dir.resolve()):
        raise RuntimeError("Ensemble audio output is missing or outside its output directory")
    naming = _normalize_output_naming(payload.get("outputNaming"))
    name = _replace_output_tokens(
        naming["template"] if naming["enabled"] else "%filename%_%stem%",
        input_path=input_path, stem=stem, stem_index=0,
        input_index=_as_int(payload.get("inputIndex")) or 1, model="Ensemble", now=started_at,
    )
    record = next((record for record in getattr(saved, "records", []) or []
                   if getattr(record, "path", None) and Path(record.path).resolve() == source.resolve()), None)
    name = _fit_windows_path(str(output_dir), name, source.suffix.lstrip("."))
    target = _claim_output_path(output_dir / f"{name}{source.suffix}", next_indices=next_output_indices)
    try:
        source.replace(target)
    except Exception:
        target.unlink(missing_ok=True)
        raise
    output = {"stem": stem, "path": str(target), "name": target.name}
    if record and record.sample_rate:
        output["sampleRate"] = record.sample_rate
    return {
        "files": [str(target)], "outputs": [output],
        "outputDir": str(output_dir.resolve()), "outputFormat": target.suffix.lstrip("."),
    }


def _workflow_separator_factory(**kwargs: Any) -> Any:
    from worker_infer import _studio_separator_type

    separator_type = _studio_separator_type()
    model_path = kwargs.pop("model_path", None)
    if model_path:
        kwargs.pop("model_dir", None)
        return separator_type(model_path=model_path, **kwargs)
    model_name = kwargs.pop("model_name")
    return separator_type.from_model_name(model_name, **kwargs)


def _workflow_snapshot_factory(payload: dict[str, Any]) -> Any:
    """Bind resolved ensemble parameters without changing ordinary workflow inheritance."""
    snapshots = payload.get("resolvedInferences")
    if snapshots is None or "workflowParameters" in payload:
        return _workflow_separator_factory
    from worker_inference_constraints import InferenceParameterError
    from worker_inference_snapshot import registered_batch_size, validate_snapshot_payload

    if not isinstance(snapshots, dict) or not snapshots:
        raise InferenceParameterError("resolvedInferences must contain model snapshots")

    def create(**kwargs: Any) -> Any:
        from worker_infer import _resolve_studio_model, _snapshot_runtime_params

        name = kwargs.get("model_name")
        snapshot = snapshots.get(name)
        if not isinstance(snapshot, dict):
            raise InferenceParameterError(f"Missing resolved inference snapshot for {name!r}")
        validate_snapshot_payload({
            "resolvedInference": snapshot,
            "inferenceParams": snapshot.get("parameters"),
            "useTta": snapshot.get("useTta"),
        })
        resolved = _resolve_studio_model(
            str(name), kwargs.get("model_dir") or payload.get("modelDir"),
            require_supported=True, require_exists=True,
        )
        parameters = _snapshot_runtime_params(
            snapshot, model_type=resolved.get("model_type"),
            config_path=resolved.get("config_path"), model_path=resolved.get("model_path"),
            registered_batch=registered_batch_size(resolved.get("entry")),
        )
        kwargs["inference_params"] = parameters
        kwargs["use_tta"] = snapshot["useTta"]
        return _workflow_separator_factory(**kwargs)

    return create


def _workflow_graph() -> Any:
    try:
        import pymss.graph as graph
    except (ImportError, ModuleNotFoundError) as exc:
        raise RuntimeError(
            "Advanced workflows require pymss.graph. Update the runtime core from Settings and retry."
        ) from exc
    if getattr(graph, "PROGRESS_EVENT_VERSION", 0) < 1:
        raise RuntimeError("This pymss runtime does not support structured workflow progress. Update the runtime core in Settings and retry.")
    return graph


def _validate_workflow_plugin_nodes(definition: Any) -> None:
    """Check declared plugin availability before the graph loader resolves types."""
    if not isinstance(definition, dict):
        return
    nodes = definition.get("nodes")
    if isinstance(nodes, list):
        node_types = [str(node.get("type") or "") for node in nodes if isinstance(node, dict)]
    else:
        prompt = definition.get("prompt", definition)
        node_types = [str(node.get("class_type") or "") for node in prompt.values() if isinstance(node, dict)] if isinstance(prompt, dict) else []
    from worker_nodes import validate_plugin_node_types
    validate_plugin_node_types(node_type for node_type in node_types if node_type)


def _is_simple_workflow(definition: dict[str, Any]) -> bool:
    return "steps" in definition and "nodes" not in definition


def _prepare_workflow_plugins(definition: dict[str, Any]) -> None:
    if not _is_simple_workflow(definition):
        # Validation already activates plugins and checks live node ownership.
        try:
            _validate_workflow_plugin_nodes(definition)
        except (ImportError, ModuleNotFoundError):
            _workflow_graph()
            raise
        return
    try:
        from worker_plugins import operation_runtime

        operation_runtime()
    except Exception as exc:  # noqa: BLE001 — missing plugins never block built-in graphs
        import sys
        print(f"[workflow] plugin nodes unavailable: {exc}", file=sys.stderr)


def _can_share_separator(definition: dict[str, Any]) -> bool:
    if _is_simple_workflow(definition):
        return True
    nodes = definition.get("nodes")
    if not isinstance(nodes, list):
        return False
    types = {str(node.get("type") or "").strip() for node in nodes if isinstance(node, dict)}
    if not any(t.removeprefix("pymss_").removesuffix("_list") in {
        "mss_separate", "vr_separate", "custom_mss_separate",
    } for t in types):
        return False
    # Only built-in graph executors have the native separator lifetime contract.
    try:
        from pymss.plugins import get_registry
    except (ImportError, ModuleNotFoundError):
        return False
    registered = get_registry().nodes
    return all(t in registered and registered[t].source in {"builtin", "pymss.builtin"} for t in types)


def _run_pymss(payload: dict[str, Any], task_id: str, input_path: str | None,
               inputs: dict[str, str] | None, output_dir: str, output_layout: str,
               *, separator_cache: Any = None, plugins_prepared: bool = False,
               next_output_indices: dict[Path, int] | None = None,
               model_downloads: DownloadFingerprints | None = None) -> dict[str, Any]:
    graph = _workflow_graph()
    definition = payload.get("workflow")
    if not isinstance(definition, dict):
        raise RuntimeError("Workflow definition is required")
    if not plugins_prepared:
        _prepare_workflow_plugins(definition)

    workbench = payload.get("workbench") is True
    output_targets = _normalize_inputs(payload.get("workbenchOutputs")) if workbench else {}
    if workbench:
        runtime_payload, runtime_inputs = payload, dict(inputs or {})
    else:
        runtime_payload, runtime_inputs = _prepare_legacy_global_input(payload, input_path, inputs)
    primary = input_path or (list(runtime_inputs.values())[0] if runtime_inputs else "")
    workflow_definition = runtime_payload["workflow"]
    simple_definition = workflow_definition if _is_simple_workflow(workflow_definition) else None
    ensemble_stem = None if workbench else _ensemble_output_stem(workflow_definition)
    started_at = datetime.now()
    task_output_dir = _workflow_task_output_dir(output_dir, primary, output_layout)

    simple_output_metadata: list[dict[str, str]] = []
    simple_params: dict[str, dict[str, Any]] | None = None
    simple_step_params: dict[str, dict[str, Any]] | None = None
    simple_model_dirs: dict[str, str | None] | None = None
    output_format = str(payload.get("outputFormat") or "").strip().lower()
    output_format = output_format or "wav"
    if simple_definition is not None:
        import pymss.workflow as pwf
        data = _prepare_simple_runtime_definition(simple_definition)
        _normalize_simple_output_formats(data)
        if not str(payload.get("outputFormat") or "").strip():
            defaults = data.get("defaults")
            if isinstance(defaults, dict):
                output_format = str(defaults.get("output_format") or output_format).strip().lower() or output_format
        if data.get("steps") == [] and simple_definition.get("ensembles"):
            # pymss' YAML loader requires a separation step. Its native DAG
            # compiler accepts an empty Workflow, allowing pure audio processing
            # while still applying the compiler's normal defaults validation.
            if data.get("version") != 1:
                raise RuntimeError("workflow version must be 1")
            defaults = data.get("defaults") or {}
            if not isinstance(defaults, dict):
                raise RuntimeError("defaults must be a mapping")
            wf = pwf.Workflow(version=1, defaults=defaults, steps=[])
        else:
            wf = pwf.load_workflow_data(data)
        simple_params = _simple_inference_params(wf)
        dag = graph.compile_workflow_to_dag(wf)
        _apply_simple_inference_params(dag, simple_params)
        if "workflowParameters" in payload:
            simple_step_params = {step.id: step.inference_params for step in wf.steps}
            simple_model_dirs = {step.id: step.model_dir for step in wf.steps}
        reserved_simple_names: set[str] = set()
        simple_output_metadata = _apply_simple_output_names(
            dag,
            data,
            input_path=primary,
            output_format=output_format,
            reserved_names=reserved_simple_names,
            apply_names=_simple_output_names(simple_definition),
        )
        simple_output_metadata.extend(_apply_simple_ensembles(
            dag,
            simple_definition,
            input_path=primary,
            output_format=output_format,
            reserved_names=reserved_simple_names,
            start_index=len(simple_output_metadata),
        ))
        _apply_simple_output_bit_depth(dag, wf.defaults)
    else:
        # The loader retains raw node data. Legacy input binding already copied it.
        data = copy.deepcopy(workflow_definition) if workflow_definition is definition else workflow_definition
        dag = graph.load_comfy_graph(data)
        for node in dag.nodes:
            if node.type in {"pymss_mss_params", "pymss_vr_params"}:
                widgets = node.data.get("widgets_values")
                if widgets:
                    widgets[0] = _workflow_batch(widgets[0], f"Workflow node {node.id}")

    _apply_runtime_device(dag, payload, simple=simple_definition is not None)
    dynamic_folders: dict[str, str] = {}
    if workbench:
        dynamic_folders = _prepare_workbench_outputs(dag, output_targets)
    native_node_types = {}
    if "workflowParameters" in payload:
        from worker_workflow_parameters import install_workflow_parameters, native_parameter_node_event

        native_node_types = {node.id: node.type for node in dag.nodes}
        install_workflow_parameters(
            graph, dag, payload["workflowParameters"],
            simple_params=simple_params, simple_step_params=simple_step_params,
            simple_model_dirs=simple_model_dirs,
            downloads=model_downloads,
            report=lambda event: emit("workflow_node_parameters", event, task_id=task_id),
        )
    task_output_dir.mkdir(parents=True, exist_ok=True)
    saved_paths: list[str] = []
    output_records: list[Any | None] = []
    with ExitStack() as cleanup:
        # Native save nodes may produce the same name for every input. Publish
        # only completed files from this task, including ordinary advanced graphs.
        prefix = ".pymss-ensemble-" if ensemble_stem is not None else ".pymss-workflow-"
        graph_output_dir = cleanup.enter_context(_output_staging_dir(task_output_dir, prefix))
        node_results: dict[int, Any] = {}
        from worker_workflow_logs import workflow_logging

        log_scope = cleanup.enter_context(workflow_logging(
            task_id, batch=isinstance(payload.get("tasks"), list) and bool(payload["tasks"]),
        ))
        if separator_cache is None:
            separator_cache = cleanup.enter_context(_separator_cache_scope(_create_workflow_separator_cache(graph, payload)))
        # Negotiate the optional kernel protocol once. Published runtimes retain
        # their existing progress API; errors from the new API never trigger a retry.
        callbacks = {"execution_event_callback": _emit_execution(task_id, log_scope)} \
            if simple_definition is None and getattr(graph, "EXECUTION_EVENT_VERSION", 0) >= 1 \
            else {"progress_event_callback": _emit_progress(task_id, log_scope)}
        if "workflowParameters" in payload:
            callback_key, callback = next(iter(callbacks.items()))
            callbacks[callback_key] = lambda event: callback(native_parameter_node_event(event))
        run_kwargs = {}
        parameters = _run_dag_parameters(graph.run_dag)
        if "host_request" in parameters:
            from pymss.operations.host_services import ReadonlyHost
            run_kwargs["host_request"] = ReadonlyHost("studio-workflow")
        if "node_results" in parameters or any(
            parameter.kind == inspect.Parameter.VAR_KEYWORD for parameter in parameters.values()
        ):
            run_kwargs["node_results"] = node_results
        def _execute_dag() -> Any:
            return graph.run_dag(
                dag,
                output_dir=graph_output_dir,
                input_path=input_path,
                inputs=runtime_inputs or None,
                **run_kwargs,
                **callbacks,
                logger=log_scope.logger,
                device=_resolve_device(payload),
                model_dir=payload.get("modelDir") or None,
                download=bool(payload.get("downloadMethod") and payload.get("downloadMethod") != "never"),
                source=str(payload.get("source") or "modelscope"),
                output_format=output_format,
                audio_params=payload.get("audioParams") if isinstance(payload.get("audioParams"), dict) else None,
                debug=bool(payload.get("debug")),
                strict=True,
                separator_cache=separator_cache,
            )

        oom_retry = False
        try:
            saved = _execute_dag()
        except Exception as exc:
            if _is_oom_error(exc) and getattr(separator_cache, "has_multiple_entries", lambda: False)():
                oom_retry = True
            else:
                raise
        if oom_retry:
            # Clear failed traceback references and intermediate artifacts before shrinking cache and retrying.
            node_results.clear()
            gc.collect()
            separator_cache.shrink_to_single()
            for child in list(graph_output_dir.iterdir()):
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    child.unlink(missing_ok=True)
            saved = _execute_dag()
        assert_rocm_operation_succeeded()
        if ensemble_stem is not None:
            return _finalize_ensemble_output(
                saved, payload=payload, input_path=primary, stem=ensemble_stem,
                output_dir=task_output_dir, temporary_dir=graph_output_dir, started_at=started_at,
                next_output_indices=next_output_indices,
            )
        original_saved_paths = [str(path).strip() for path in saved if path is not None and str(path).strip()]
        records = getattr(saved, "records", None) or []
        record_map = {Path(r.path).resolve(): r for r in records if getattr(r, "path", None)}
        output_records = [record_map.get(Path(path).resolve()) for path in original_saved_paths]
        if workbench:
            # Plugin-owned persistent artifacts may not have an explicit UI
            # directory binding. Publish them to the task's selected directory.
            from pymss.plugins import get_registry
            for record in output_records:
                registration = get_registry().nodes.get(getattr(record, "node_type", ""))
                if registration and registration.source.startswith("plugin:"):
                    output_targets.setdefault(str(record.node_id), str(task_output_dir))
            saved_paths = _publish_workbench_outputs(
                original_saved_paths, output_records, simple_output_metadata, output_targets, graph_output_dir, dynamic_folders,
                next_output_indices=next_output_indices,
            )
        else:
            if simple_output_metadata:
                simple_output_metadata = _match_simple_output_metadata(output_records, simple_output_metadata)
            saved_paths = _finalize_simple_output_paths(
                original_saved_paths,
                simple_output_metadata,
                task_output_dir,
                source_root=graph_output_dir,
                next_output_indices=next_output_indices,
            )

    output_stems = [item["stem"] for item in simple_output_metadata] \
        if len(simple_output_metadata) == len(saved_paths) else []
    outputs: list[dict[str, Any]] = []
    named_outputs = {item["node_id"]: item for item in simple_output_metadata} if workbench else {}
    for index, path in enumerate(saved_paths):
        rec = output_records[index] if index < len(output_records) else None
        stem = output_stems[index] if index < len(output_stems) else ""
        if workbench:
            stem = str(named_outputs.get(str(rec.node_id) if rec else "", {}).get("stem") or "")
        if not stem and rec and rec.stem:
            stem = rec.stem
        if not stem:
            stem = _workflow_output_stem(original_saved_paths[index], primary)
        item: dict[str, Any] = {
            "stem": stem,
            "path": path,
            "name": Path(path.replace("\\", "/")).name,
        }
        if workbench and rec:
            item["nodeId"] = str(rec.node_id)
        if rec and rec.sample_rate:
            item["sampleRate"] = rec.sample_rate
        if rec and getattr(rec, "kind", "") == "file":
            item.update({"kind": "file", "mediaType": getattr(rec, "media_type", "application/octet-stream")})
        outputs.append(item)

    # Non-output leaf nodes (plugin STRING producers: ASR text, measurements,
    # MIDI paths) surface as nodeValues so the task result carries their work.
    node_values: list[dict[str, Any]] = []
    published_paths = dict(zip(original_saved_paths, saved_paths))
    try:
        from pymss.graph.core import StringArtifact

        for node in dag.nodes:
            result = node_results.get(node.id)
            if result is None or not getattr(result, "outputs", None):
                continue
            for slot, artifact in result.outputs.items():
                if isinstance(artifact, StringArtifact):
                    node_values.append({
                        "nodeId": node.id,
                        "nodeType": str(native_node_types.get(node.id, node.type)),
                        "slot": slot,
                        "value": published_paths.get(str(artifact.value), str(artifact.value)),
                    })
    except Exception:
        pass

    result_payload = {
        "files": saved_paths,
        "outputs": outputs,
        "outputDir": str(Path(saved_paths[0]).parent.resolve()) if workbench and saved_paths else str(task_output_dir.resolve()),
        **({"outputDirectories": sorted({str(Path(path).parent.resolve()) for path in saved_paths})} if workbench else {}),
        "outputFormat": output_format,
    }
    if node_values:
        result_payload["nodeValues"] = node_values
    return result_payload


def cmd_infer_workflow(payload: dict[str, Any]) -> int:
    # Batch mode: a list of per-input tasks shares one workflow.
    raw_tasks = payload.get("tasks")
    if isinstance(raw_tasks, list) and raw_tasks:
        return _cmd_infer_workflow_batch(payload, raw_tasks)

    task_id = str(payload.get("taskId") or "")
    input_path = str(payload.get("input") or "").strip()
    inputs = _normalize_inputs(payload.get("inputs"))
    output_dir = _normalize_output_dir(payload.get("output"))
    output_layout = _normalize_output_layout(payload.get("outputLayout"))
    if not task_id:
        mark_request_reusable(True)
        return emit_error("WORKFLOW_TASK_ID_MISSING", "Workflow task id is required")
    # No input required: a self-contained graph (load widgets carry real
    # paths) runs without runtime inputs. pymss raises a precise DAGError
    # otherwise, which we forward below.

    persisted_cache = False
    scoped_cleanup = ExitStack()
    try:
        source_path = Path(input_path) if input_path else (Path(next(iter(inputs.values()))) if inputs else None)
        emit("task_started", {
            "workflow": payload.get("workflowName"),
            "input": str(source_path) if source_path else "(graph inputs)",
            "output": str(_workflow_task_output_dir(output_dir, str(source_path) if source_path else "workflow", output_layout)),
        }, task_id=task_id)
        emit("task_stage", {"stage": "validating_input", "message": "Validating workflow input", "progress": 12}, task_id=task_id)
        if source_path and not source_path.exists():
            mark_request_reusable(True)
            return emit_error("INPUT_NOT_FOUND", f"Input not found: {source_path}", task_id=task_id)

        emit("task_stage", {"stage": "separating", "message": "Running workflow", "progress": 35}, task_id=task_id)
        begin_rocm_operation()
        run_options: dict[str, Any] = {}
        definition = payload.get("workflow")
        if isinstance(definition, dict) and _keep_loaded_workflow_models():
            _prepare_workflow_plugins(definition)
            run_options["plugins_prepared"] = True
            cache, persisted_cache = _acquire_workflow_separator_cache(
                payload, can_share=_can_share_separator(definition),
            )
            if cache is not None:
                run_options["separator_cache"] = cache if persisted_cache else scoped_cleanup.enter_context(_separator_cache_scope(cache))
        result = _run_pymss(payload, task_id, input_path=input_path or None, inputs=inputs or None,
                             output_dir=output_dir, output_layout=output_layout, **run_options)
        assert_rocm_operation_succeeded()
        emit("task_stage", {"stage": "writing_output", "message": "Collecting workflow outputs", "progress": 92}, task_id=task_id)
        emit("task_done", {**result, "outputRoot": output_dir}, task_id=task_id)
        if not rocm_worker_poisoned():
            mark_request_reusable(True)
        return 0
    except RocmWorkerAbort as aborted:
        if persisted_cache:
            release_cached_workflow_separators()
        return _emit_workflow_failure(task_id, aborted.error)
    except Exception as exc:
        if persisted_cache:
            release_cached_workflow_separators()
        return _emit_workflow_failure(task_id, exc)
    except BaseException:
        if persisted_cache:
            release_cached_workflow_separators()
        raise
    finally:
        scoped_cleanup.close()


def _cmd_infer_workflow_batch(payload: dict[str, Any], raw_tasks: list[Any]) -> int:
    first_task_id = ""
    if raw_tasks and isinstance(raw_tasks[0], dict):
        first_task_id = str(raw_tasks[0].get("taskId") or "")
    root_task_id = str(payload.get("taskId") or first_task_id or "")
    output_dir = _normalize_output_dir(payload.get("output"))
    output_layout = _normalize_output_layout(payload.get("outputLayout"))
    output_format = str(payload.get("outputFormat") or "wav")
    if not root_task_id:
        mark_request_reusable(True)
        return emit_error("WORKFLOW_TASK_ID_MISSING", "Workflow task id is required")

    failed = False
    fatal_failure = False
    persisted_cache = False
    active_task_id: str | None = None
    terminal_task_ids: set[str] = set()
    batch_cleanup = ExitStack()
    try:
        definition = payload.get("workflow")
        batch_options: dict[str, Any] = {"next_output_indices": {}}
        if "workflowParameters" in payload:
            batch_options["model_downloads"] = {}
        if isinstance(definition, dict):
            _prepare_workflow_plugins(definition)
            batch_options["plugins_prepared"] = True
            cache, persisted_cache = _acquire_workflow_separator_cache(
                payload, can_share=_can_share_separator(definition),
            )
            if cache is not None:
                # Rebuild each DAG, but let pymss reuse compatible models across files.
                batch_options["separator_cache"] = (
                    cache if persisted_cache else batch_cleanup.enter_context(_separator_cache_scope(cache))
                )
        aborted_error: tuple[str, Exception] | None = None
        for input_index, item in enumerate(raw_tasks, 1):
            raise_if_cancelled()
            if not isinstance(item, dict):
                continue
            task_id = str(item.get("taskId") or "")
            input_path = str(item.get("input") or "").strip()
            item_inputs = _normalize_inputs(item.get("inputs"))
            if not task_id:
                failed = True
                emit_error("WORKFLOW_TASK_ID_MISSING", "Batch task missing taskId", task_id=root_task_id)
                continue
            # input/inputs optional when the graph carries its own paths; pymss
            # raises a precise DAGError if a load node ends up unresolved.
            source_name = input_path or (next(iter(item_inputs.values())) if item_inputs else "")
            emit("task_started", {
                "workflow": payload.get("workflowName"),
                "input": source_name,
                "output": str(_workflow_task_output_dir(output_dir, source_name or "workflow", output_layout)),
            }, task_id=task_id)
            emit("task_stage", {"stage": "validating_input", "message": "Validating workflow input", "progress": 12}, task_id=task_id)
            active_task_id = task_id
            clear_after_oom = False
            try:
                with task_logging(task_id):
                    begin_rocm_operation()
                    result = _run_pymss({**payload, "taskId": task_id, "inputIndex": item.get("inputIndex", input_index),
                                        **({"workbenchOutputs": item.get("workbenchOutputs", payload.get("workbenchOutputs"))}
                                           if payload.get("workbench") is True else {})}, task_id,
                                        input_path=input_path or None,
                                        inputs=item_inputs or None,
                                        output_dir=output_dir, output_layout=output_layout,
                                        **batch_options)
                    assert_rocm_operation_succeeded()
                    emit("task_stage", {"stage": "writing_output", "message": "Collecting workflow outputs", "progress": 92}, task_id=task_id)
                    emit("task_done", {**result, "outputRoot": output_dir}, task_id=task_id)
                    terminal_task_ids.add(task_id)
            except Exception as exc:
                failed = True
                _emit_workflow_failure(task_id, exc)
                terminal_task_ids.add(task_id)
                category = _classify_workflow_exception(exc)
                if category == "unrecoverable":
                    fatal_failure = True
                    aborted_error = (task_id, exc)
                    active_task_id = None
                    break
                if category == "oom":
                    fatal_failure = True
                    clear_after_oom = True
            active_task_id = None
            if clear_after_oom:
                # Release failed traceback tensors before trying the next file on a single-model budget.
                gc.collect()
                batch_cache = batch_options.get("separator_cache")
                if batch_cache is not None and hasattr(batch_cache, "shrink_to_single"):
                    batch_cache.shrink_to_single()
        if aborted_error is not None:
            failed_task_id, cause = aborted_error
            abort_detail = f"Batch aborted after unrecoverable accelerator failure in task {failed_task_id}: {cause}"
            for item in raw_tasks:
                if isinstance(item, dict):
                    remaining_task_id = str(item.get("taskId") or "")
                    if remaining_task_id and remaining_task_id not in terminal_task_ids:
                        _emit_workflow_failure(remaining_task_id, cause, detail=abort_detail)
                        terminal_task_ids.add(remaining_task_id)
        if not fatal_failure and not rocm_worker_poisoned():
            mark_request_reusable(True)
        elif persisted_cache:
            release_cached_workflow_separators()
        return 1 if failed else 0
    except RocmWorkerAbort as aborted:
        if persisted_cache:
            release_cached_workflow_separators()
        primary_task_id = active_task_id if active_task_id and active_task_id not in terminal_task_ids else None
        if primary_task_id is None:
            for item in raw_tasks:
                if isinstance(item, dict):
                    candidate_id = str(item.get("taskId") or "")
                    if candidate_id and candidate_id not in terminal_task_ids:
                        primary_task_id = candidate_id
                        break
        if primary_task_id is not None:
            _emit_workflow_failure(primary_task_id, aborted.error)
            terminal_task_ids.add(primary_task_id)
        abort_detail = (
            f"Batch aborted after unrecoverable ROCm failure in task {primary_task_id}: {aborted.error}"
            if primary_task_id
            else f"Batch aborted after unrecoverable ROCm failure: {aborted.error}"
        )
        for item in raw_tasks:
            if isinstance(item, dict):
                remaining_task_id = str(item.get("taskId") or "")
                if remaining_task_id and remaining_task_id not in terminal_task_ids:
                    _emit_workflow_failure(remaining_task_id, aborted.error, detail=abort_detail)
                    terminal_task_ids.add(remaining_task_id)
        return 1
    except Exception as exc:
        if persisted_cache:
            release_cached_workflow_separators()
        detail = traceback.format_exc()
        for item in raw_tasks:
            if isinstance(item, dict):
                item_task_id = str(item.get("taskId") or "")
                if item_task_id and item_task_id not in terminal_task_ids:
                    emit_error("WORKFLOW_RUN_FAILED", str(exc), detail, task_id=item_task_id)
        return 1
    except BaseException:
        if persisted_cache:
            release_cached_workflow_separators()
        raise
    finally:
        batch_cleanup.close()
