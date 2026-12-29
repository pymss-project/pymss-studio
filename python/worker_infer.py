from __future__ import annotations

import errno
import gc
import inspect
import json
import math
import os
import re
import stat
import sys
import time
import traceback
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from datetime import datetime
from pathlib import Path
from threading import Lock
from typing import Any, Iterator
from uuid import uuid4

from worker_audio import _apply_stereo_pan, _equal_power_fade, _read_audio, _resample_audio
from worker_rocm import (
    RocmCompatibilityError, RocmInferenceError, RocmWorkerAbort, assert_rocm_operation_succeeded,
    begin_rocm_operation, model_native_checks, rocm_worker_poisoned,
    run_rocm_initialization,
)
from worker_models import (
    _derive_overlap_size_from_num_overlap,
    auxiliary_paths_for,
    config_path_for,
    get_any_model_entry,
    is_user_model_entry,
    load_parameter_resolution,
    model_path_for,
)
from worker_protocol import ProtocolLogHandler, _as_bool, _as_float, _as_int, current_log_task_id, emit, emit_error, mark_request_reusable, task_logging
from worker_cancel import TaskCancelled, cancellable, finish_device_work, raise_if_cancelled
from worker_inference_constraints import InferenceParameterError, validate_chunk_size
from worker_inference_snapshot import (
    SNAPSHOT_PARAMS_VERSION,
    compute_inference_fingerprint,
    parse_inference_params_version,
    registered_batch_size,
    validate_snapshot_against_resolution,
    validate_snapshot_payload,
)
from worker_paths import normalize_output_dir as _normalize_output_dir


class ModelNotFoundError(RuntimeError):
    pass


class ModelDownloadError(RuntimeError):
    pass


_FATAL_ACCELERATOR_MARKERS = (
    "cuda error:",
    "cudnn_status_",
    "cublas_status_",
    "cusolver_status_",
    "cufft_",
    "device-side assert",
    "device side assert",
    "illegal memory access",
    "illegal address",
    "launch failure",
    "context is destroyed",
    "context has been destroyed",
    "device lost",
    "memory access fault",
    "no kernel image is available",
    "invalid device function",
    "hip error",
    "hiperror",
    "miopenstatus",
    "xpu error",
    "sycl::",
    "ur_result_error",
    "pi_error_",
    "mps backend",
    "mpsgraph",
    "command buffer exited with error",
)


def is_oom_error(exc: BaseException) -> bool:
    name = type(exc).__name__.lower()
    if "outofmemory" in name:
        return True
    message = str(exc).lower()
    return (
        "out of memory" in message
        or "cublas_status_alloc_failed" in message
        or "hip out of memory" in message
        or "hiperroroutofmemory" in message
        or "miopenstatusallocfailed" in message
    )


def classify_accelerator_exception(exc: BaseException, *, poisoned: bool | None = None) -> str:
    """Classify an accelerator failure in one pass: 'unrecoverable', 'oom', or 'local'."""
    if rocm_worker_poisoned() if poisoned is None else poisoned:
        return "unrecoverable"
    saw_oom = False
    saw_unrecoverable = False
    seen: set[int] = set()
    current: BaseException | None = exc
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        if isinstance(current, RocmCompatibilityError):
            saw_unrecoverable = True
        elif isinstance(current, RocmInferenceError):
            if getattr(current, "code", "") == "ROCM_OUT_OF_MEMORY":
                saw_oom = True
            else:
                saw_unrecoverable = True
        elif is_oom_error(current):
            saw_oom = True
        else:
            name = type(current).__name__.lower()
            message = str(current).lower()
            if (
                "acceleratorerror" in name
                or "cudaerror" in name
                or "distbackenderror" in name
                or any(marker in message for marker in _FATAL_ACCELERATOR_MARKERS)
            ):
                saw_unrecoverable = True
        current = current.__cause__ if current.__cause__ is not None else current.__context__
    if saw_unrecoverable:
        return "unrecoverable"
    if saw_oom:
        return "oom"
    return "local"


def _recorded_separate_failure(separator: Any) -> tuple[Exception, str, str] | None:
    recorded = getattr(separator, "_studio_separate_failure", None)
    if (
        isinstance(recorded, tuple)
        and len(recorded) == 3
        and isinstance(recorded[0], Exception)
        and isinstance(recorded[1], str)
        and isinstance(recorded[2], str)
    ):
        return recorded
    return None


def _empty_accelerator_cache() -> None:
    torch = sys.modules.get("torch")
    if torch is None:
        return
    for attr in ("cuda", "xpu", "mps"):
        backend = getattr(torch, attr, None)
        empty_cache = getattr(backend, "empty_cache", None) if backend is not None else None
        if not callable(empty_cache):
            continue
        is_available = getattr(backend, "is_available", None)
        try:
            if callable(is_available) and not is_available():
                continue
            empty_cache()
        except Exception:
            pass


class RuntimeCompatibilityError(RuntimeError):
    pass


class JsonLogHandler(ProtocolLogHandler):
    def __init__(
        self,
        task_id: str,
        node_id_provider: Any = None,
        level_provider: Any = None,
        task_id_provider: Any = None,
    ) -> None:
        super().__init__(
            event_type="task_log",
            task_id=task_id,
            task_id_provider=task_id_provider,
            node_id_provider=node_id_provider,
            level_provider=level_provider,
            source="pymss",
            emitter=lambda *args, **kwargs: emit(*args, **kwargs),
        )


@contextmanager
def separation_logging(
    task_id: str,
    *,
    node_id_provider: Any = None,
    task_id_provider: Any = None,
) -> Iterator[Any]:
    """Use one bridge for individual files, batches and native workflows."""
    import logging

    try:
        from pymss import get_separation_logger
        logger = get_separation_logger()
    except Exception:
        yield None
        return
    console = getattr(logger, "console_handler", None)
    handler = JsonLogHandler(
        task_id,
        node_id_provider=node_id_provider,
        task_id_provider=task_id_provider,
        level_provider=(lambda: console.level) if console is not None else None,
    )
    console_handlers = [
        item for item in getattr(logger, "handlers", [])
        if isinstance(item, logging.StreamHandler) and not isinstance(item, logging.FileHandler)
    ]
    previous_propagate = getattr(logger, "propagate", False)

    def suppress_console(_record: Any) -> bool:
        return False

    for item in console_handlers:
        item.addFilter(suppress_console)
    logger.addHandler(handler)
    # SDK formatters may mutate the shared LogRecord. Capture its original fields
    # before any preserved SDK file handler formats it.
    logger.handlers = [handler, *[item for item in getattr(logger, "handlers", []) if item is not handler]]
    logger.propagate = False
    try:
        yield logger
    finally:
        try:
            logger.removeHandler(handler)
        except Exception:
            logger.handlers = [item for item in logger.handlers if item is not handler]
        handler.close()
        logger.propagate = previous_propagate
        for item in console_handlers:
            item.removeFilter(suppress_console)


def _normalize_output_naming(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {"enabled": False, "template": "", "stem_order": []}
    template = str(value.get("template") or "").strip()
    stem_order = value.get("stemOrder")
    if not isinstance(stem_order, list):
        stem_order = []
    return {
        "enabled": bool(value.get("enabled")) and bool(template),
        "template": template,
        "stem_order": [str(item or "").strip() for item in stem_order if str(item or "").strip()],
    }


WINDOWS_RESERVED_FILENAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{index}" for index in range(1, 10)),
    *(f"LPT{index}" for index in range(1, 10)),
}
MAX_FILENAME_PART_BYTES = 200
_WIN_MAX_PATH = 259


def _truncate_utf8(value: str, max_bytes: int) -> str:
    encoded = value.encode("utf-8")
    if len(encoded) <= max_bytes:
        return value
    return encoded[:max_bytes].decode("utf-8", errors="ignore").rstrip(" ._")


def _safe_filename_part(value: str) -> str:
    text = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip(" ._")
    text = re.sub(r"\s*_\s*", "_", text).strip(" ._")
    text = _truncate_utf8(text, MAX_FILENAME_PART_BYTES) or "output"
    reserved_key = text.split(".", 1)[0].upper()
    if reserved_key in WINDOWS_RESERVED_FILENAMES or text in {".", ".."}:
        text = f"{text}_"
    return text


def _fit_windows_path(save_dir: str, name: str, extension: str) -> str:
    if os.name != "nt":
        return name
    full_path = os.path.join(save_dir, f"{name}.{extension}")
    # Reserve 5 chars for _claim_output_path collision suffixes (_2 … _999).
    limit = _WIN_MAX_PATH - 5
    if len(full_path) <= limit:
        return name
    excess = len(full_path) - limit
    target_len = len(name) - excess
    if target_len < 10:
        return name
    keep_tail = min(30, target_len // 3)
    keep_head = target_len - keep_tail
    truncated = (name[:keep_head] + name[-keep_tail:]).strip(" ._")
    return truncated or name


def _stem_rank(stem: str, order: list[str]) -> int:
    key = stem.strip().lower()
    for index, item in enumerate(order):
        if item.strip().lower() == key:
            return index
    return len(order) + 1000


def _replace_output_tokens(
    template: str,
    *,
    input_path: str,
    stem: str,
    stem_index: int,
    input_index: int,
    model: str,
    now: datetime,
) -> str:
    values = {
        "%index%": f"{stem_index + 1:02d}",
        "%input_number%": f"{max(1, input_index):02d}",
        "%filename%": Path(input_path).stem,
        "%stem%": stem,
        "%model%": model,
        "%yyyyMMdd%": now.strftime("%Y%m%d"),
        "%hhmmss%": now.strftime("%H%M%S"),
        "%ddmmss%": now.strftime("%d%M%S"),
    }
    name = template
    for token, value in values.items():
        name = name.replace(token, value)
    return _safe_filename_part(name)


def _output_path_candidates(path: Path, start: int) -> Iterator[Path]:
    for index in range(start, start + 999):
        yield path if index == 1 else path.with_name(f"{path.stem}_{index}{path.suffix}")
    for _ in range(10):
        yield path.with_name(f"{path.stem}_{uuid4().hex}{path.suffix}")


def _claim_output_path(path: Path, reserved: set[Path] | None = None, *,
                       next_indices: dict[Path, int] | None = None) -> Path:
    """Reserve an unused output path so concurrent workers cannot overwrite it."""
    path.parent.mkdir(parents=True, exist_ok=True)
    start = next_indices.get(path, 1) if next_indices is not None else 1
    for index, candidate in enumerate(_output_path_candidates(path, start), start):
        if reserved is not None and candidate in reserved:
            continue
        try:
            candidate.touch(exist_ok=False)
        except FileExistsError:
            continue
        if next_indices is not None:
            next_indices[path] = index + 1
        return candidate
    raise FileExistsError(f"Failed to reserve a unique output filename: {path}")


def _normalize_audio_tracks(value: Any) -> list[int] | None:
    if value is None:
        return None
    if not isinstance(value, list) or not value or any(
        not isinstance(item, int) or isinstance(item, bool) or item <= 0 for item in value
    ):
        raise ValueError("audioTracks must be a non-empty list of positive audio track numbers")
    return sorted(set(value))


class _BatchReader:
    """Hand one native decode future from a file to its immediate successor."""

    def __init__(self) -> None:
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pymss-prefetch")
        self.next_path: str | None = None
        self.current: Future | None = None
        self.pending: Future | None = None

    def advance(self, next_path: str | None) -> None:
        # Always advance, even when a file vanished before process_folder could load it.
        self.current, self.pending = self.pending, None
        self.next_path = next_path


def _studio_separator_type() -> type[Any]:
    """Build the pymss adapter lazily so non-inference worker commands do not import Torch."""
    from pymss import MSSeparator  # type: ignore

    class StudioMSSeparator(MSSeparator):
        _studio_batch_reader: _BatchReader | None = None

        def _submit_load(self, load_executor: ThreadPoolExecutor, paths: list[str], index: int,
                         *args: Any, **kwargs: Any) -> Future | None:
            # pymss asks for index 1 just before separating a single input.
            # Use its loader and decode options, but a batch-owned executor so
            # closing this file's executor need not wait for the next decode.
            reader = self._studio_batch_reader
            if reader is not None and len(paths) == 1:
                if index == 0 and reader.current is not None:
                    future, reader.current = reader.current, None
                    return future
                if index == 1 and reader.next_path is not None:
                    raise_if_cancelled()
                    reader.pending = super()._submit_load(reader.executor, [reader.next_path], 0, *args, **kwargs)
                    return None
            return super()._submit_load(load_executor, paths, index, *args, **kwargs)

        def update_inference_params(self, config: Any, params: Any) -> Any:
            updated = super().update_inference_params(config, params)
            validate_chunk_size(self.model_type, config, config.get("audio", {}).get("chunk_size"))
            return updated

        def __init__(self, *args: Any, output_naming: Any = None, output_model: str = "", **kwargs: Any) -> None:
            if kwargs.get("target_instrument_override") is None:
                kwargs.pop("target_instrument_override", None)
            else:
                parameters = inspect.signature(MSSeparator.__init__).parameters
                if "target_instrument_override" not in parameters and not any(
                    parameter.kind == inspect.Parameter.VAR_KEYWORD for parameter in parameters.values()
                ):
                    raise RuntimeCompatibilityError(
                        "The active pymss kernel does not support this model's target instrument override. "
                        "Update the kernel or synchronize runtime dependencies in Settings before retrying."
                    )
            from worker_rocm import configure_rocm_runtime
            configure_rocm_runtime(kwargs.get("device", "auto"), kwargs.get("device_ids"), kwargs.get("logger"))
            initialize = super().__init__
            run_rocm_initialization(lambda: initialize(*args, **kwargs), kwargs.get("device", "auto"))
            params = kwargs.get("inference_params") or {}
            model = getattr(self, "model", None)
            config = getattr(self, "config", None)
            inference = getattr(config, "inference", {})
            training = getattr(config, "training", {})
            amp = inference.get("use_amp") if hasattr(inference, "get") else None
            if amp is None:
                amp = training.get("use_amp", params.get("use_amp", True)) if hasattr(training, "get") else params.get("use_amp", True)
            if isinstance(getattr(model, "use_amp", None), bool):
                amp = model.use_amp
            self._studio_rocm_checks = model_native_checks(model, use_amp=bool(amp), device=getattr(self, "device", kwargs.get("device", "auto")))
            from worker_infer_accel import optimize_separator_inference
            self._studio_accel = optimize_separator_inference(
                self,
                logger=getattr(self, "logger", kwargs.get("logger")),
            )
            self._studio_output_lock = Lock()
            self._studio_claimed_paths: set[Path] = set()
            self._studio_last_outputs: list[dict[str, str]] = []
            self._studio_input_path = ""
            self._studio_input_index = 1
            self._studio_now = datetime.now()
            self._studio_input_contexts: dict[str, deque[dict[str, Any]]] = {}
            self._studio_active_context: dict[str, Any] | None = None
            self._studio_active_output_count = 0
            self._studio_output_sources: dict[Path, str] = {}
            self._studio_track_failure: str | None = None
            self._studio_separate_failure: tuple[Exception, str, str] | None = None
            self._studio_bind_output_naming(output_naming, output_model)

        def _studio_bind_output_naming(self, output_naming: Any, output_model: str) -> None:
            self._studio_next_output_indices: dict[Path, int] = {}
            self._studio_naming = _normalize_output_naming(output_naming)
            self._studio_output_model = output_model
            self._studio_expected_output_count = self._calculate_expected_output_count()
            stems = self._stems_to_save() or list(self.config.training.instruments)
            ordered_stems = [stem for _, stem in sorted(
                enumerate(stems),
                key=lambda pair: (_stem_rank(str(pair[1]), self._studio_naming["stem_order"]), pair[0]),
            )]
            self._studio_stem_indices = {
                str(stem).strip().lower(): index
                for index, stem in enumerate(ordered_stems)
            }

        def _record_studio_separate_failure(self, exc: Exception, category: str, detail: str) -> None:
            existing = _recorded_separate_failure(self)
            if existing is not None:
                if existing[1] == "unrecoverable":
                    return
                if existing[1] == "oom" and category == "local":
                    return
            self._studio_separate_failure = (exc, category, detail)

        def separate(self, *args: Any, **kwargs: Any) -> Any:
            from worker_rocm import run_rocm_inference
            in_folder_progress = bool(getattr(self, "_studio_folder_progress", False))
            if in_folder_progress:
                prior = _recorded_separate_failure(self)
                if prior is not None and prior[1] == "unrecoverable":
                    raise prior[0]
            separate = super().separate
            previous_batch = getattr(self, "_studio_progress_batch", None)
            batch = None
            if in_folder_progress:
                batches = self._stem_batches_to_save()
                matches = [index + 1 for index, stems in enumerate(batches) if stems == kwargs.get("stems")]
                if len(batches) > 1 and len(matches) == 1:
                    batch = (matches[0], len(batches))
            self._studio_progress_batch = batch
            try:
                checks = getattr(self, "_studio_rocm_checks", ())
                return run_rocm_inference(
                    lambda: separate(*args, **kwargs), getattr(self, "device", "auto"),
                    getattr(self, "device_ids", None), getattr(self, "logger", None),
                    **({"required_checks": checks} if checks else {}),
                )
            except Exception as exc:
                if in_folder_progress:
                    category = classify_accelerator_exception(exc, poisoned=rocm_worker_poisoned())
                    self._record_studio_separate_failure(exc, category, traceback.format_exc())
                raise
            finally:
                self._studio_progress_batch = previous_batch

        def _calculate_expected_output_count(self) -> int:
            try:
                instruments = list(self.config.training.instruments)
                batches = self._stem_batches_to_save()
                count = sum(len(instruments if batch is None else batch) for batch in batches)
                return max(1, count)
            except Exception:
                return 1

        def _input_paths_for_context(self, input_folder: str, input_index: int) -> list[tuple[Path, int]]:
            source = Path(input_folder)
            if source.is_file():
                return [(source, max(1, input_index))]
            if source.is_dir():
                # Match pymss.MSSeparator.process_folder() ordering so output
                # indices stay aligned with the upstream processing loop.
                return [
                    (source / name, max(1, input_index + offset))
                    for offset, name in enumerate(os.listdir(source))
                ]
            raise FileNotFoundError(errno.ENOENT, "Input path does not exist", input_folder)

        def _prepare_output_contexts(self, input_folder: str, input_index: int) -> None:
            contexts: dict[str, deque[dict[str, Any]]] = {}
            for path, current_index in self._input_paths_for_context(input_folder, input_index):
                contexts.setdefault(path.stem, deque()).append({
                    "file_name": path.stem,
                    "source_name": path.name,
                    "input_path": str(path),
                    "input_index": current_index,
                    "now": datetime.now(),
                })
            self._studio_input_contexts = contexts
            self._studio_active_context = None
            self._studio_active_output_count = 0

        def _output_context_for(self, file_name: str) -> dict[str, Any]:
            active = getattr(self, "_studio_active_context", None)
            expected_output_count = max(1, int(getattr(self, "_studio_expected_output_count", 1)))
            active_output_count = int(getattr(self, "_studio_active_output_count", 0))
            input_contexts = getattr(self, "_studio_input_contexts", {})
            if (
                active is None
                or active.get("file_name") != file_name
                or active_output_count >= expected_output_count
            ):
                pending = input_contexts.get(file_name)
                track_context = getattr(self, "_studio_track_context", None)
                active = pending.popleft() if pending else {
                    "file_name": file_name,
                    "source_name": track_context["source_name"] if track_context else file_name,
                    "input_path": str(Path(track_context["input_path"]).with_name(
                        file_name + Path(track_context["input_path"]).suffix,
                    )) if track_context else file_name,
                    "input_index": track_context["input_index"] if track_context else 1,
                    "now": track_context["now"] if track_context else datetime.now(),
                }
                self._studio_active_context = active
                active_output_count = 0
            self._studio_active_output_count = active_output_count + 1
            return active

        def _discard_outputs_for_failed_inputs(self, success_files: set[str]) -> None:
            kept_outputs: list[dict[str, str]] = []
            output_sources = getattr(self, "_studio_output_sources", {})
            for output in self._studio_last_outputs:
                path = Path(str(output.get("path") or ""))
                source_name = output_sources.get(path)
                if source_name is None or source_name in success_files:
                    kept_outputs.append(output)
                    continue
                try:
                    path.unlink(missing_ok=True)
                except OSError as exc:
                    self.logger.warning(f"Cannot remove incomplete output: {path}, error: {exc}")
                self._studio_claimed_paths.discard(path)
                self._studio_next_output_indices.clear()
                output_sources.pop(path, None)
            self._studio_last_outputs = kept_outputs

        def _save_output(self, instr: str, audio: Any, sr: int, file_name: str, save_dir: str) -> None:
            # Reserve names under the lock, then let both pymss save threads encode.
            with self._studio_output_lock:
                context = self._output_context_for(file_name)
                stem = str(instr or "").strip() or file_name
                if self._studio_naming["enabled"]:
                    target_name = _replace_output_tokens(
                        self._studio_naming["template"],
                        input_path=str(context.get("input_path") or self._studio_input_path),
                        stem=stem,
                        stem_index=self._studio_stem_indices.get(stem.lower(), len(self._studio_stem_indices)),
                        input_index=int(context.get("input_index") or self._studio_input_index),
                        model=self._studio_output_model,
                        now=context.get("now") or self._studio_now,
                    )
                else:
                    target_name = _safe_filename_part(f"{file_name}_{stem}")

                target_name = _fit_windows_path(save_dir, target_name, self.output_format.lower())
                preferred = Path(save_dir) / f"{target_name}.{self.output_format.lower()}"
                target = _claim_output_path(
                    preferred, self._studio_claimed_paths, next_indices=self._studio_next_output_indices,
                )
                self._studio_claimed_paths.add(target)

            try:
                self.save_audio(audio, sr, target.stem, str(target.parent))
            except Exception:
                with self._studio_output_lock:
                    self._studio_claimed_paths.discard(target)
                    self._studio_next_output_indices.pop(preferred, None)
                    target.unlink(missing_ok=True)
                raise

            with self._studio_output_lock:
                self._studio_last_outputs.append({"stem": stem, "path": str(target)})
                output_sources = getattr(self, "_studio_output_sources", None)
                if output_sources is None:
                    output_sources = {}
                    self._studio_output_sources = output_sources
                output_sources[target] = str(context.get("source_name") or file_name)

        def process_folder(self, input_folder: str, input_index: int = 1, audio_tracks: list[int] | None = None) -> list[str]:
            """Delegate media processing to pymss while retaining Studio task output policy."""
            self._studio_last_outputs = []
            self._studio_output_sources = {}
            self._studio_track_failure = None
            self._studio_separate_failure = None
            self._prepare_output_contexts(input_folder, input_index)
            previous_folder_progress = getattr(self, "_studio_folder_progress", False)
            self._studio_folder_progress = True
            source = Path(input_folder)
            try:
                if audio_tracks is None:
                    success_files = super().process_folder(input_folder)
                else:
                    process_tracks = getattr(super(), "process_audio_tracks", None)
                    if not callable(process_tracks):
                        raise RuntimeCompatibilityError(
                            "The active pymss kernel does not support audio track selection. "
                            "Update the kernel in Settings before retrying."
                        )
                    selected = _normalize_audio_tracks(audio_tracks)
                    self._studio_track_context = {
                        "source_name": source.name,
                        "input_path": str(source),
                        "input_index": max(1, input_index),
                        "now": datetime.now(),
                    }
                    try:
                        results = process_tracks(input_folder, audio_tracks=selected)
                    except (ValueError, OSError) as exc:
                        # Preserve the path so the caller can distinguish an unreadable
                        # input from a failure in a shared output or dependency.
                        if isinstance(exc, OSError) and exc.filename:
                            raise
                        self._studio_track_failure = str(exc)
                        success_files = []
                    else:
                        failed_track = next((item for item in results if not item.get("success")), None)
                        if failed_track and failed_track.get("error"):
                            self._studio_track_failure = (
                                f"Audio track {failed_track.get('index')} could not be processed: {failed_track['error']}"
                            )
                        success_files = [source.name] if results and all(item.get("success") for item in results) else []
            except (Exception, RocmWorkerAbort):
                self._discard_outputs_for_failed_inputs(set())
                raise
            finally:
                self._studio_folder_progress = previous_folder_progress
                self._studio_input_contexts = {}
                self._studio_active_context = None
                self._studio_active_output_count = 0
                self._studio_track_context = None
            self._discard_outputs_for_failed_inputs(set(success_files))
            return success_files

        def studio_outputs(self) -> list[dict[str, str]]:
            return sorted(
                self._studio_last_outputs,
                key=lambda output: (
                    self._studio_stem_indices.get(str(output.get("stem") or "").lower(), len(self._studio_stem_indices)),
                    str(output.get("path") or "").lower(),
                ),
            )

    return StudioMSSeparator


def _separation_progress_payload(separator: Any, done: Any, total: Any, message: str | None) -> dict[str, Any] | None:
    try:
        done_value, total_value = float(done), float(total)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(done_value) or not math.isfinite(total_value):
        return None
    model_type = getattr(separator, "model_type", None)
    normalized_type = model_type.strip().lower() if isinstance(model_type, str) else ""
    payload: dict[str, Any] = {
        "stage": "separating", "message": message or "Separating",
        "unit": ("patches" if normalized_type == "vr" else "seconds") if normalized_type else None,
    }
    batch = getattr(separator, "_studio_progress_batch", None)
    if batch is not None and total_value > 0 and 0 <= done_value <= total_value:
        index, count = batch
        done_value += (index - 1) * total_value
        total_value *= count
        payload.update(stemBatchIndex=index, stemBatchCount=count)
    if not math.isfinite(done_value) or not math.isfinite(total_value):
        return None
    return {**payload, "done": done_value, "total": total_value}


def resolve_pymss_output_dir(output_dir: str, success_files: list[str], fallback_input: str, save_as_folder: bool) -> str:
    if not save_as_folder:
        return str(Path(output_dir))
    file_name = Path(success_files[0]).stem if success_files else Path(fallback_input).stem
    return str(Path(output_dir) / file_name)

def _emit_inference_error(exc: Exception, task_id: str, *, detail: str | None = None) -> int:
    explicit_detail = detail is not None
    if detail is None:
        detail = traceback.format_exc()
        if detail.strip() == "NoneType: None":
            detail = ""
    if isinstance(exc, ModelNotFoundError):
        return emit_error("MODEL_NOT_FOUND", str(exc), detail, task_id=task_id)
    if isinstance(exc, ModelDownloadError):
        return emit_error("MODEL_DOWNLOAD_FAILED", str(exc), detail, task_id=task_id)
    if isinstance(exc, (RocmInferenceError, RocmCompatibilityError)):
        if not explicit_detail and getattr(exc, "original_traceback", None):
            detail = f"{exc.original_traceback}\n{detail}" if detail else str(exc.original_traceback)
        return emit_error(exc.code, str(exc), detail, task_id=task_id,
                          extra={"workerRestartRequired": rocm_worker_poisoned(), "outputPolicy": "preserve_completed"})
    if isinstance(exc, RuntimeCompatibilityError):
        return emit_error("RUNTIME_OUTDATED", str(exc), task_id=task_id)
    if isinstance(exc, InferenceParameterError):
        return emit_error("INFERENCE_PARAMS_INVALID", str(exc), task_id=task_id)
    message = str(exc)
    lowered = message.lower()
    if "no audio stream found" in lowered:
        return emit_error(
            "INPUT_AUDIO_STREAM_MISSING",
            message,
            detail,
            task_id=task_id,
        )
    if "invalid data found" in lowered or "could not open input" in lowered:
        return emit_error(
            "INPUT_MEDIA_UNSUPPORTED",
            message,
            detail,
            task_id=task_id,
        )
    return emit_error("INFERENCE_FAILED", message, detail, task_id=task_id)


def _emit_batch_abort_errors(
    batch_tasks: list[dict[str, Any]],
    terminal_task_ids: set[str],
    active_task_id: str | None,
    exc: Exception,
    *,
    reason: str,
) -> None:
    primary_task_id = active_task_id if active_task_id and active_task_id not in terminal_task_ids else None
    if primary_task_id is None:
        for item in batch_tasks:
            candidate_id = str(item.get("taskId") or "")
            if candidate_id and candidate_id not in terminal_task_ids:
                primary_task_id = candidate_id
                break
    if primary_task_id is not None:
        _emit_inference_error(exc, primary_task_id)
        terminal_task_ids.add(primary_task_id)
    abort_detail = (
        f"Batch aborted after {reason} in task {primary_task_id}: {exc}"
        if primary_task_id
        else f"Batch aborted after {reason}: {exc}"
    )
    for item in batch_tasks:
        remaining_task_id = str(item.get("taskId") or "")
        if remaining_task_id and remaining_task_id not in terminal_task_ids:
            _emit_inference_error(exc, remaining_task_id, detail=abort_detail)
            terminal_task_ids.add(remaining_task_id)

_SEPARATOR_CACHE: dict[str, Any] = {"key": None, "separator": None}


def _keep_loaded_model() -> bool:
    return os.environ.get("PYMSS_STUDIO_KEEP_MODEL") == "1"


def _file_identity(path_value: Any) -> tuple[int, int] | None:
    """Size and modification time, so a file replaced at the same path is loaded again."""
    if not path_value:
        return None
    try:
        stat = Path(path_value).stat()
    except OSError:
        return None
    return stat.st_size, stat.st_mtime_ns


def _separator_cache_key(resolved: dict[str, Any], *, device: str, device_ids: list[int], use_tta: bool, inference_params: dict[str, Any]) -> tuple[Any, ...]:
    return (
        resolved.get("model_type"),
        resolved.get("model_path"),
        _file_identity(resolved.get("model_path")),
        resolved.get("config_path"),
        _file_identity(resolved.get("config_path")),
        resolved.get("target_instrument_override"),
        device,
        tuple(device_ids),
        bool(use_tta),
        json.dumps(inference_params, sort_keys=True, default=str),
    )


def _rebind_cached_separator(
    separator: Any,
    *,
    payload: dict[str, Any],
    progress_callback: Any,
    logger: Any,
    output_format: str,
    audio_params: dict[str, Any],
    selected_stems: list[str],
    save_as_folder: bool,
) -> None:
    """Point a resident separator at this job without reloading its weights."""
    separator.progress_callback = progress_callback
    model = getattr(separator, "model", None)
    if model is not None and hasattr(model, "progress_callback"):
        model.progress_callback = progress_callback
    separator.logger = logger
    separator.output_format = output_format
    separator.audio_params = audio_params
    separator.debug = bool(payload.get("debug", False))
    instruments = list(separator.config.training.instruments)
    store_dirs = _store_dirs_for_selected_stems(str(payload["output"]), selected_stems)
    if isinstance(store_dirs, str):
        store_dirs = {stem: store_dirs for stem in instruments}
    else:
        valid_stems = {stem.lower() for stem in instruments}
        store_dirs = {stem: directory for stem, directory in store_dirs.items() if stem.lower() in valid_stems}
    separator.store_dirs = store_dirs
    separator.save_as_folder = bool(save_as_folder and len(set(separator.store_dirs.values())) == 1)
    separator._studio_bind_output_naming(payload.get("outputNaming"), str(payload.get("model") or ""))
    separator._studio_claimed_paths = set()
    separator._studio_last_outputs = []
    separator._studio_input_contexts = {}
    separator._studio_active_context = None
    separator._studio_active_output_count = 0
    separator._studio_output_sources = {}
    separator._studio_track_failure = None
    separator._studio_separate_failure = None
    separator._studio_track_context = None
    separator._studio_folder_progress = False


def _release_separator(separator: Any, *, reuse: bool) -> None:
    if separator is None:
        return
    if reuse and _keep_loaded_model() and getattr(separator, "_studio_cache_key", None) is not None:
        previous = _SEPARATOR_CACHE.get("separator")
        if previous is not None and previous is not separator:
            _close_separator(previous)
        _SEPARATOR_CACHE["key"] = separator._studio_cache_key
        _SEPARATOR_CACHE["separator"] = separator
        return
    if _SEPARATOR_CACHE.get("separator") is separator:
        _SEPARATOR_CACHE["key"] = None
        _SEPARATOR_CACHE["separator"] = None
    _close_separator(separator)


def release_cached_separator() -> None:
    separator = _SEPARATOR_CACHE.get("separator")
    _SEPARATOR_CACHE["key"] = None
    _SEPARATOR_CACHE["separator"] = None
    _close_separator(separator)


def has_resident_accelerator_separator() -> bool:
    separator = _SEPARATOR_CACHE.get("separator")
    if separator is None:
        return False
    device = getattr(separator, "device", None)
    if device is None:
        return True
    return not str(device).strip().lower().startswith("cpu")


def _close_separator(separator: Any) -> None:
    if separator is None or rocm_worker_poisoned():
        return
    close = getattr(separator, "close", None)
    if callable(close):
        try:
            close()
        except Exception:
            pass
    else:
        try:
            separator.del_cache()
        except Exception:
            pass


def _normalize_selected_stems(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    stems: list[str] = []
    seen: set[str] = set()
    for item in value:
        stem = str(item or "").strip()
        if not stem or stem.lower() in seen:
            continue
        stems.append(stem)
        seen.add(stem.lower())
    return stems

def _store_dirs_for_selected_stems(output_dir: str, selected_stems: list[str]) -> Any:
    if not selected_stems:
        return output_dir
    return {stem: output_dir for stem in selected_stems}

def _normalize_output_layout(value: Any) -> str:
    return "flat" if str(value or "").strip().lower() == "flat" else "folders"


def _normalize_device_ids(value: Any) -> list[int]:
    raw_ids = value if isinstance(value, list) else [value]
    device_ids: list[int] = []
    for raw_id in raw_ids:
        try:
            device_id = int(raw_id)
        except (TypeError, ValueError):
            continue
        if device_id >= 0 and device_id not in device_ids:
            device_ids.append(device_id)
    return device_ids or [0]


def _resolve_separator_device(device: Any, device_ids: Any) -> tuple[str, list[int], str]:
    requested_device = str(device or "auto").strip().lower() or "auto"
    normalized_ids = _normalize_device_ids(device_ids)
    if requested_device != "cuda":
        return requested_device, normalized_ids, requested_device

    # pymss currently leaves an explicit `device="cuda"` unchanged. PyTorch
    # interprets that bare value as the process default CUDA device (normally
    # cuda:0), so the selected device id would otherwise be ignored. Let
    # pymss's auto path resolve the indexed CUDA device from device_ids.
    try:
        import torch
    except ImportError as exc:
        raise RuntimeError("CUDA was selected, but PyTorch is not installed") from exc
    if not torch.cuda.is_available():
        raise RuntimeError("CUDA was selected, but CUDA is not available")
    device_count = int(torch.cuda.device_count())
    invalid_ids = [device_id for device_id in normalized_ids if device_id >= device_count]
    if invalid_ids:
        raise RuntimeError(
            f"CUDA device id(s) {invalid_ids} are unavailable; detected {device_count} CUDA device(s)"
        )
    return "auto", normalized_ids, f"cuda:{normalized_ids[0]}"


def _resolve_studio_model(
    model_name: str,
    model_dir: str | None,
    *,
    require_supported: bool,
    require_exists: bool,
) -> dict[str, Any]:
    entry = get_any_model_entry(model_name)
    if require_supported and not bool(getattr(entry, "supported", True)):
        reason = str(getattr(entry, "unsupported_reason", "") or "unsupported")
        raise RuntimeError(f"Model {model_name!r} is not supported: {reason}")
    model_path = model_path_for(entry, model_dir)
    config_path = config_path_for(entry, model_dir)
    auxiliary_paths = auxiliary_paths_for(entry, model_dir)
    required_paths = [model_path]
    if config_path is not None:
        required_paths.append(config_path)
    required_paths.extend(auxiliary_paths)
    missing = [path for path in required_paths if not path.is_file()]
    if require_exists and missing:
        raise FileNotFoundError(
            f"Model {model_name!r} is missing required file(s): {', '.join(str(path) for path in missing)}"
        )
    return {
        "entry": entry,
        "model_type": getattr(entry, "model_type", None),
        "model_path": str(model_path),
        "config_path": str(config_path) if config_path else None,
        "auxiliary_paths": [str(path) for path in auxiliary_paths],
        "target_instrument_override": (
            None if is_user_model_entry(entry) else getattr(entry, "target_instrument_override", "") or None
        ),
    }


def _prepare_separator(
    *,
    payload: dict[str, Any],
    task_id: str,
    progress_callback: Any,
    logger: Any,
) -> Any:
    model_name = payload.get("model")
    if not model_name:
        raise ValueError("Missing model name")
    # pymss reports progress after each processed chunk, where stopping leaves no GPU work queued.
    progress_callback = cancellable(progress_callback)
    model_dir = payload.get("modelDir") or None
    download = bool(payload.get("download", True))
    source = payload.get("source") or "modelscope"
    download_method = payload.get("downloadMethod") or "aria2c"
    endpoint = payload.get("endpoint") or None
    # Version dispatch runs before device probing so an invalid snapshot fails without touching
    # Torch. v4 carries a frozen resolvedInference snapshot and bypasses the legacy sanitize/enrich
    # path (which treats 0 as "Default"); v1-3 keep their historical meaning.
    params_version = parse_inference_params_version(payload.get("inferenceParamsVersion"))
    snapshot: dict[str, Any] | None = None
    if params_version == SNAPSHOT_PARAMS_VERSION:
        snapshot = validate_snapshot_payload(payload)
        use_tta = bool(snapshot["useTta"])
        inference_params = dict(snapshot["parameters"])
    else:
        use_tta = bool(payload.get("useTta", False))
        inference_params = normalize_inference_params(
            payload.get("inferenceParams"),
            payload.get("inferenceParamsVersion"),
        )
    device, device_ids, resolved_device_label = _resolve_separator_device(
        payload.get("device"), payload.get("deviceIds")
    )
    output_format = payload.get("outputFormat") or "wav"
    selected_stems = _normalize_selected_stems(payload.get("selectedStems"))
    debug = bool(payload.get("debug", False))
    audio_params = normalize_audio_params(payload.get("audioParams"))

    emit("task_log", {
        "level": "info",
        "message": f"Runtime device: {resolved_device_label} (device_ids={device_ids})",
    }, task_id=task_id)

    if download:
        emit("task_stage", {"stage": "downloading_model", "message": "Checking model files"}, task_id=task_id)
    else:
        emit("task_stage", {"stage": "ensuring_model", "message": "Checking model files"}, task_id=task_id)
    emit("task_stage", {"stage": "loading_runtime", "message": "Loading separation runtime"}, task_id=task_id)
    StudioMSSeparator = _studio_separator_type()
    emit("task_stage", {"stage": "loading_model", "message": "Loading model"}, task_id=task_id)
    downloaded_now = False
    try:
        resolved = _resolve_studio_model(model_name, model_dir, require_supported=True, require_exists=True)
    except Exception as resolve_exc:
        if not download:
            raise ModelNotFoundError(str(resolve_exc)) from resolve_exc
        from pymss import model_download as pymss_model_download  # type: ignore
        from pymss.model_download import download_model  # type: ignore
        from worker_download import download_studio_model, effective_proxy_url, files_for_studio_model, prepare_pymss_download
        emit("task_stage", {"stage": "downloading_model", "message": "Downloading model files"}, task_id=task_id)
        try:
            prepare_pymss_download(pymss_model_download, task_id, download_model, download_method)
            _entry, files = files_for_studio_model(model_name, model_dir)
            download_studio_model(
                pymss_model_download,
                model_name,
                files,
                source=source,
                endpoint=endpoint,
                proxy=effective_proxy_url(),
                task_id=task_id,
                entry=_entry,
            )
            resolved = _resolve_studio_model(model_name, model_dir, require_supported=True, require_exists=True)
            downloaded_now = True
        except Exception as download_exc:
            raise ModelDownloadError(str(download_exc)) from download_exc
    if not isinstance(resolved, dict):
        raise RuntimeError(f"resolve_model returned unexpected result for {model_name!r}: {type(resolved).__name__}")
    resolved_model_type = resolved.get('model_type')
    resolved_model_path = resolved.get('model_path')
    if not resolved_model_type or not resolved_model_path:
        missing = [key for key in ('model_type', 'model_path') if not resolved.get(key)]
        raise RuntimeError(f"resolve_model result for {model_name!r} is missing required field(s): {', '.join(missing)}")
    batch = registered_batch_size(resolved.get("entry"))
    if snapshot is not None:
        runtime_inference_params = _snapshot_runtime_params(
            snapshot,
            model_type=resolved_model_type,
            config_path=resolved.get('config_path'),
            model_path=resolved_model_path,
            downloaded_now=downloaded_now,
            registered_batch=batch,
        )
    else:
        runtime_inference_params = _enrich_inference_params_for_model(
            model_type=resolved_model_type,
            config_path=resolved.get('config_path'),
            inference_params=inference_params,
        )
        if batch is not None:
            runtime_inference_params.setdefault("batch_size", batch)
    target_options = {}
    if resolved.get('target_instrument_override') is not None:
        target_options['target_instrument_override'] = resolved['target_instrument_override']
    cache_key = _separator_cache_key(
        resolved,
        device=device,
        device_ids=device_ids,
        use_tta=use_tta,
        inference_params=runtime_inference_params,
    )
    cached = _SEPARATOR_CACHE.get("separator")
    if _keep_loaded_model() and cached is not None and _SEPARATOR_CACHE.get("key") == cache_key:
        _rebind_cached_separator(
            cached,
            payload=payload,
            progress_callback=progress_callback,
            logger=logger,
            output_format=output_format,
            audio_params=audio_params,
            selected_stems=selected_stems,
            save_as_folder=bool(payload.get("saveAsFolder", False)),
        )
        emit("task_log", {
            "level": "info",
            "message": "Reusing the model already loaded on the device",
        }, task_id=task_id)
        return cached
    if cached is not None:
        release_cached_separator()
        del cached
    separator = StudioMSSeparator(
        model_type=resolved_model_type,
        model_path=resolved_model_path,
        config_path=resolved.get('config_path'),
        **target_options,
        device=device,
        device_ids=device_ids,
        output_format=output_format,
        use_tta=use_tta,
        store_dirs=_store_dirs_for_selected_stems(str(payload["output"]), selected_stems),
        save_as_folder=bool(payload.get("saveAsFolder", False)),
        audio_params=audio_params,
        logger=logger,
        debug=debug,
        progress_callback=progress_callback,
        inference_params=runtime_inference_params,
        output_naming=payload.get("outputNaming"),
        output_model=str(model_name or ""),
    )
    separator._studio_cache_key = cache_key
    return separator


def _snapshot_runtime_params(
    snapshot: dict[str, Any],
    *,
    model_type: str | None,
    config_path: str | None,
    model_path: str | None,
    downloaded_now: bool = False,
    registered_batch: int | None = None,
) -> dict[str, Any]:
    """Validate a v4 snapshot against the model as it exists now and return it unchanged.

    No rounding, defaulting or model-library re-merge happens here: the frozen parameters are
    passed to pymss verbatim, so an explicit overlap_size=0 really means zero overlap."""
    resolution = load_parameter_resolution(model_type, config_path, model_path, registered_batch)
    accepted: tuple[str, ...] = ()
    if downloaded_now:
        # Metadata for a model whose weights were absent could only hash "no weights"; the task
        # itself just fetched them, so that pre-download fingerprint is still the submitted one.
        accepted = (compute_inference_fingerprint(
            model_type, config_path, model_path, registered_batch, ignore_model_stat=True,
        ),)
    return validate_snapshot_against_resolution(snapshot, resolution, accepted_fingerprints=accepted)


def normalize_inference_params(payload_params: Any, version: Any = None) -> dict[str, Any]:
    if not isinstance(payload_params, dict):
        return {}

    params = dict(payload_params)
    try:
        version_value = int(version) if version is not None else None
    except (TypeError, ValueError):
        version_value = None

    if version_value is not None and version_value >= 2:
        if params.get("standardize") in {"", "default"}:
            params.pop("standardize", None)
        if params.get("normalize") in {"", "default"}:
            params.pop("normalize", None)
        return params

    # Legacy desktop tasks used `normalize` for input standardization and did not
    # send the new output-normalize flag separately. If `standardize` is absent,
    # treat the historical `normalize` field as the old input standardization
    # switch and default the new output normalize to False.
    if "standardize" not in params and "normalize" in params:
        legacy_standardize = params.pop("normalize")
        params["standardize"] = legacy_standardize
        params["normalize"] = False
        return params

    if "standardize" in params and "normalize" not in params:
        params["normalize"] = False
    elif "standardize" not in params and "normalize" not in params:
        params["standardize"] = True
        params["normalize"] = False
    return params


def _sanitize_runtime_inference_params(params: dict[str, Any]) -> dict[str, Any]:
    next_params = dict(params or {})

    def _drop_non_positive_int(key: str) -> None:
        if key not in next_params:
            return
        value = _as_int(next_params.get(key))
        if value is None or value <= 0:
            next_params.pop(key, None)
            return
        next_params[key] = value

    for numeric_key in ("batch_size", "overlap_size", "num_overlap", "chunk_size", "window_size"):
        _drop_non_positive_int(numeric_key)

    if "aggression" in next_params:
        aggression_value = _as_int(next_params.get("aggression"))
        if aggression_value is None or aggression_value < 0:
            next_params.pop("aggression", None)
        else:
            next_params["aggression"] = aggression_value

    if "post_process_threshold" in next_params:
        threshold_value = _as_float(next_params.get("post_process_threshold"))
        if threshold_value is None or threshold_value < 0:
            next_params.pop("post_process_threshold", None)
        else:
            next_params["post_process_threshold"] = threshold_value

    for bool_key in ("enable_post_process", "high_end_process", "standardize", "normalize"):
        if bool_key not in next_params:
            continue
        bool_value = _as_bool(next_params.get(bool_key))
        if bool_value is None:
            next_params.pop(bool_key, None)
        else:
            next_params[bool_key] = bool_value

    return next_params



def _enrich_inference_params_for_model(
    *,
    model_type: str | None,
    config_path: str | None,
    inference_params: dict[str, Any],
) -> dict[str, Any]:
    params = _sanitize_runtime_inference_params(inference_params)
    normalized_model_type = str(model_type or '').strip().lower()
    if normalized_model_type == 'vr':
        params.pop('num_overlap', None)
        return params
    if normalized_model_type == 'apollo':
        params.pop('num_overlap', None)
        return params
    if not config_path or not Path(config_path).is_file():
        params.pop('num_overlap', None)
        return params

    try:
        from pymss.config import load_config, to_plain  # type: ignore

        config = to_plain(load_config(str(config_path)))
    except Exception:
        params.pop('num_overlap', None)
        return params

    inference = config.get('inference') if isinstance(config, dict) else None
    audio = config.get('audio') if isinstance(config, dict) else None
    inference = inference if isinstance(inference, dict) else {}
    audio = audio if isinstance(audio, dict) else {}

    explicit_overlap_size = _as_int(params.get('overlap_size'))
    explicit_num_overlap = _as_int(params.get('num_overlap'))
    config_overlap_size = _as_int(inference.get('overlap_size'))
    config_num_overlap = _as_int(inference.get('num_overlap'))
    chunk_size = _as_int(params.get('chunk_size'))
    # Use pymss's effective chunk size before converting the MSST overlap count.
    if chunk_size is None:
        chunk_size = _as_int(inference.get('chunk_size'))
    if chunk_size is None:
        chunk_size = _as_int(audio.get('chunk_size'))
    validate_chunk_size(normalized_model_type, config, chunk_size)

    if explicit_overlap_size is None:
        derived_overlap_size: int | None = None
        if explicit_num_overlap is not None:
            derived_overlap_size = _derive_overlap_size_from_num_overlap(chunk_size, explicit_num_overlap)
        elif config_overlap_size is None and config_num_overlap is not None:
            derived_overlap_size = _derive_overlap_size_from_num_overlap(chunk_size, config_num_overlap)
        if derived_overlap_size is not None:
            params['overlap_size'] = derived_overlap_size

    params.pop('num_overlap', None)
    return params



def normalize_audio_params(payload_audio_params: Any) -> dict[str, Any]:
    defaults = {
        "wav_bit_depth": "FLOAT",
        "flac_bit_depth": "PCM_24",
        "mp3_bit_rate": "320k",
        "m4a_bit_rate": "512k",
        "m4a_codec": "aac",
        "m4a_aac_at_quality": 2,
    }
    if not isinstance(payload_audio_params, dict):
        return defaults
    normalized = {
        **defaults,
        **payload_audio_params,
    }
    normalized["m4a_codec"] = "aac"
    return normalized


def _refers_to_input(error: OSError, input_path: str) -> bool:
    if not error.filename:
        return False
    filename = os.fsdecode(error.filename)
    if Path(filename) == Path(input_path):
        return True
    # Some decoders report the resolved filename, even for a path selected via an alias.
    return Path(os.path.realpath(filename)) == Path(os.path.realpath(input_path))


def _emit_input_error(error: OSError, task_id: str) -> int:
    code = "INPUT_NOT_FOUND" if isinstance(error, (FileNotFoundError, NotADirectoryError)) else "INPUT_READ_FAILED"
    return emit_error(code, str(error), task_id=task_id)


def cmd_infer_batch(payload: dict[str, Any]) -> int:
    raw_tasks = payload.get("tasks")
    if not isinstance(raw_tasks, list) or not raw_tasks:
        return emit_error("INPUT_NOT_FOUND", "Missing batch tasks", task_id=payload.get("taskId") or None)

    first_id = raw_tasks[0].get("taskId") if isinstance(raw_tasks[0], dict) else None
    root_task_id = str(payload.get("taskId") or first_id or f"sep_{int(datetime.now().timestamp())}")
    output_root = _normalize_output_dir(payload.get("output"))
    output_format = payload.get("outputFormat") or "wav"
    output_layout = _normalize_output_layout(payload.get("outputLayout"))
    save_as_folder = output_layout == "folders"
    batch_tasks: list[dict[str, Any]] = []

    for index, item in enumerate(raw_tasks):
        if not isinstance(item, dict):
            return emit_error("INPUT_NOT_FOUND", f"Invalid batch task at index {index}", task_id=root_task_id)
        task_id = str(item.get("taskId") or "").strip()
        if not task_id:
            return emit_error("INPUT_NOT_FOUND", f"Missing taskId for batch task {index + 1}", task_id=root_task_id)

    for index, item in enumerate(raw_tasks):
        task_id = str(item["taskId"]).strip()
        input_path = str(item.get("input") or "").strip()
        if not input_path:
            emit_error("INPUT_NOT_FOUND", f"Missing input path for batch task {task_id}", task_id=task_id)
            continue
        source_path = Path(input_path)
        try:
            regular_file = stat.S_ISREG(source_path.stat().st_mode)
        except OSError as error:
            _emit_input_error(error, task_id)
            continue
        try:
            audio_tracks = _normalize_audio_tracks(item.get("audioTracks"))
        except ValueError as exc:
            emit_error("INFERENCE_FAILED", str(exc), task_id=task_id)
            continue
        batch_tasks.append({
            "taskId": task_id,
            "input": str(source_path),
            "inputIndex": int(item.get("inputIndex") or index + 1),
            "audioTracks": audio_tracks,
            "prefetchPath": str(source_path) if regular_file and audio_tracks is None else None,
        })

    if not batch_tasks:
        mark_request_reusable(True)
        return 1
    prepare_task_id = batch_tasks[0]["taskId"]
    cleanup = ExitStack()
    separator = None
    reader = None
    active_task_id: str | None = None
    terminal_task_ids: set[str] = set()
    failed = len(batch_tasks) != len(raw_tasks)
    fatal_failure = False
    reuse = False
    last_progress: dict[str, Any] | None = None
    last_progress_task_id: str | None = None
    last_progress_at: float | None = None

    def emit_batch_progress(done: Any, total: Any, message: str | None = None) -> None:
        nonlocal last_progress, last_progress_task_id, last_progress_at
        progress = _separation_progress_payload(separator, done, total, message)
        if progress is None:
            return
        now = time.monotonic()
        task_changed = active_task_id != last_progress_task_id
        if not task_changed and not _should_emit_progress(
            progress,
            last_progress,
            last_progress_at,
            now,
            boundary=_is_progress_boundary(done, total),
        ):
            return
        last_progress = progress
        last_progress_task_id = active_task_id
        last_progress_at = now
        targets = [active_task_id] if active_task_id else [item["taskId"] for item in batch_tasks]
        for task_id in targets:
            if not task_id:
                continue
            emit("task_progress", progress, task_id=task_id)

    try:
        begin_rocm_operation()
        Path(output_root).mkdir(parents=True, exist_ok=True)
        first_item = batch_tasks[0]
        first_output = resolve_pymss_output_dir(output_root, [], first_item["input"], save_as_folder)
        emit("task_started", {"model": payload.get("model"), "input": first_item["input"], "output": first_output}, task_id=prepare_task_id)
        emit("task_stage", {"stage": "validating_input", "message": "Validating input"}, task_id=prepare_task_id)
        logger = cleanup.enter_context(separation_logging(
            prepare_task_id,
            task_id_provider=current_log_task_id,
        ))
        emit("task_stage", {"stage": "checking_device", "message": "Checking execution device"}, task_id=prepare_task_id)
        separator = _prepare_separator(
            payload={**payload, "output": output_root, "saveAsFolder": save_as_folder},
            task_id=prepare_task_id,
            progress_callback=emit_batch_progress,
            logger=logger,
        )
        if len(batch_tasks) > 1:
            reader = _BatchReader()
            separator._studio_batch_reader = reader
        aborted_error: tuple[str, Exception] | None = None
        for index, item in enumerate(batch_tasks):
            raise_if_cancelled()
            if reader is not None:
                following = batch_tasks[index + 1] if index + 1 < len(batch_tasks) else None
                reader.advance(following["prefetchPath"] if item["prefetchPath"] and following else None)
            task_id = item["taskId"]
            active_task_id = task_id
            clear_after_oom = False
            task_failed = False
            with task_logging(task_id):
                begin_rocm_operation()
                if index > 0:
                    item_output = resolve_pymss_output_dir(output_root, [], item["input"], save_as_folder)
                    emit("task_started", {"model": payload.get("model"), "input": item["input"], "output": item_output}, task_id=task_id)
                emit("task_stage", {"stage": "separating", "message": "Separating"}, task_id=task_id)
                success_files: list[str] = []
                try:
                    success_files = separator.process_folder(item["input"], int(item.get("inputIndex") or 1), item.get("audioTracks"))
                    assert_rocm_operation_succeeded()
                except Exception as exc:
                    # A recorded HIP failure takes precedence over the underlying exception.
                    try:
                        assert_rocm_operation_succeeded()
                    except Exception as item_exc:
                        _emit_inference_error(item_exc, task_id)
                        terminal_task_ids.add(task_id)
                        failed = True
                        fatal_failure = True
                        task_failed = True
                        category = classify_accelerator_exception(item_exc, poisoned=rocm_worker_poisoned())
                        if category == "unrecoverable":
                            aborted_error = (task_id, item_exc)
                        elif category == "oom":
                            clear_after_oom = True
                    else:
                        # Only errors attributed to this input are local. A shared dependency
                        # or output directory failure still aborts the remaining batch.
                        if isinstance(exc, OSError) and _refers_to_input(exc, item["input"]):
                            _emit_input_error(exc, task_id)
                            terminal_task_ids.add(task_id)
                            failed = True
                            task_failed = True
                        elif classify_accelerator_exception(exc, poisoned=rocm_worker_poisoned()) == "oom":
                            _emit_inference_error(exc, task_id)
                            terminal_task_ids.add(task_id)
                            failed = True
                            fatal_failure = True
                            task_failed = True
                            clear_after_oom = True
                        else:
                            raise
                if not task_failed:
                    separate_failure = _recorded_separate_failure(separator)
                    if separate_failure is not None:
                        failure_exc, category, failure_detail = separate_failure
                        separator._studio_separate_failure = None
                        del separate_failure
                        _emit_inference_error(failure_exc, task_id, detail=failure_detail)
                        terminal_task_ids.add(task_id)
                        failed = True
                        task_failed = True
                        if category == "unrecoverable":
                            fatal_failure = True
                            aborted_error = (task_id, failure_exc)
                        elif category == "oom":
                            fatal_failure = True
                            clear_after_oom = True
                        del failure_exc, failure_detail
                    elif Path(item["input"]).name not in {Path(name).name for name in success_files}:
                        emit_error("INFERENCE_FAILED", getattr(separator, "_studio_track_failure", None) or
                                   f"Batch separation did not produce outputs for {Path(item['input']).name}", task_id=task_id)
                        terminal_task_ids.add(task_id)
                        failed = True
                        task_failed = True
                    else:
                        task_output = resolve_pymss_output_dir(output_root, success_files, item["input"], save_as_folder)
                        emit("task_stage", {"stage": "writing_output", "message": "Collecting outputs"}, task_id=task_id)
                        outputs = separator.studio_outputs()
                        emit("task_done", {
                            "files": [output["path"] for output in outputs],
                            "outputs": outputs,
                            "outputDir": str(Path(task_output).resolve()),
                            "outputRoot": output_root,
                            "outputFormat": output_format,
                        }, task_id=task_id)
                        terminal_task_ids.add(task_id)
            active_task_id = None
            if aborted_error is not None:
                break
            if clear_after_oom:
                gc.collect()
                if not rocm_worker_poisoned():
                    _empty_accelerator_cache()
        if aborted_error is not None:
            failed_task_id, cause = aborted_error
            abort_detail = f"Batch aborted after unrecoverable accelerator failure in task {failed_task_id}: {cause}"
            for item in batch_tasks:
                remaining_task_id = str(item.get("taskId") or "")
                if remaining_task_id and remaining_task_id not in terminal_task_ids:
                    _emit_inference_error(cause, remaining_task_id, detail=abort_detail)
                    terminal_task_ids.add(remaining_task_id)
        active_task_id = None
        reuse = not fatal_failure and not rocm_worker_poisoned()
        if reuse:
            mark_request_reusable(True)
        return 1 if failed else 0
    except TaskCancelled as cancelled:
        if reader is not None:
            # Stop queued reads and drain the device before joining a running CPU decode.
            reader.executor.shutdown(wait=False, cancel_futures=True)
            finish_device_work()
            cancelled.device_work_finished = True
        raise
    except RocmWorkerAbort as aborted:
        fatal_failure = True
        _emit_batch_abort_errors(
            batch_tasks, terminal_task_ids, active_task_id, aborted.error,
            reason="unrecoverable ROCm failure",
        )
        return 1
    except Exception as exc:
        fatal_failure = True
        _emit_batch_abort_errors(
            batch_tasks, terminal_task_ids, active_task_id, exc,
            reason="batch failure",
        )
        return 1
    finally:
        if reader is not None:
            separator._studio_batch_reader = None
            reader.executor.shutdown(wait=True, cancel_futures=True)
        _release_separator(separator, reuse=reuse)
        cleanup.close()


_PROGRESS_MIN_INTERVAL_SECONDS = 0.08


def _is_progress_boundary(done: Any, total: Any) -> bool:
    try:
        done_val = float(done)
        total_val = float(total)
    except (TypeError, ValueError):
        return False
    return (
        math.isfinite(done_val)
        and math.isfinite(total_val)
        and (done_val <= 0 or (total_val > 0 and done_val >= total_val))
    )


def _should_emit_progress(
    progress: dict[str, Any],
    previous: dict[str, Any] | None,
    last_emit_at: float | None,
    now: float,
    *,
    boundary: bool = False,
) -> bool:
    if previous is None or last_emit_at is None:
        return True
    if progress == previous:
        return False
    if boundary:
        return True
    for key in ("stage", "message", "unit", "stemBatchIndex", "stemBatchCount"):
        if progress.get(key) != previous.get(key):
            return True
    if _is_progress_boundary(progress.get("done"), progress.get("total")):
        return True
    return (now - last_emit_at) >= _PROGRESS_MIN_INTERVAL_SECONDS


def cmd_infer(payload: dict[str, Any]) -> int:
    if isinstance(payload.get("tasks"), list):
        return cmd_infer_batch(payload)

    task_id = payload.get("taskId") or f"sep_{int(datetime.now().timestamp())}"
    model_name = payload.get("model")
    input_path = payload.get("input")
    output_dir = _normalize_output_dir(payload.get("output"))
    if not model_name:
        mark_request_reusable(True)
        return emit_error("MODEL_NOT_FOUND", "Missing model name", task_id=task_id)
    if not input_path:
        mark_request_reusable(True)
        return emit_error("INPUT_NOT_FOUND", "Missing input path", task_id=task_id)
    if not Path(input_path).exists():
        mark_request_reusable(True)
        return emit_error("INPUT_NOT_FOUND", f"Input path does not exist: {input_path}", task_id=task_id)
    emit("task_stage", {"stage": "checking_device", "message": "Checking execution device"}, task_id=task_id)
    try:
        _resolve_separator_device(payload.get("device"), payload.get("deviceIds"))
    except Exception as exc:
        mark_request_reusable(True)
        return emit_error("DEVICE_CONFIG_INVALID", str(exc), task_id=task_id)

    output_format = payload.get("outputFormat") or "wav"
    output_layout = _normalize_output_layout(payload.get("outputLayout"))
    save_as_folder = output_layout == "folders"
    task_output = resolve_pymss_output_dir(output_dir, [], input_path, save_as_folder)

    last_progress: dict[str, Any] | None = None
    last_progress_at: float | None = None

    def emit_separation_progress(done: Any, total: Any, message: str | None = None) -> None:
        nonlocal last_progress, last_progress_at
        progress = _separation_progress_payload(separator, done, total, message)
        if progress is None:
            return
        now = time.monotonic()
        if not _should_emit_progress(
            progress,
            last_progress,
            last_progress_at,
            now,
            boundary=_is_progress_boundary(done, total),
        ):
            return
        last_progress = progress
        last_progress_at = now
        emit("task_progress", progress, task_id=task_id)

    separator = None
    cleanup = ExitStack()
    reuse = False
    try:
        begin_rocm_operation()
        emit("task_started", {"model": model_name, "input": input_path, "output": task_output}, task_id=task_id)
        emit("task_stage", {"stage": "validating_input", "message": "Validating input"}, task_id=task_id)
        Path(output_dir).mkdir(parents=True, exist_ok=True)

        logger = cleanup.enter_context(separation_logging(task_id))

        separator = _prepare_separator(
            payload={
                **payload,
                "output": output_dir,
                "saveAsFolder": save_as_folder,
            },
            task_id=task_id,
            progress_callback=emit_separation_progress,
            logger=logger,
        )
        emit("task_stage", {"stage": "separating", "message": "Separating"}, task_id=task_id)
        success_files = separator.process_folder(input_path, int(payload.get("inputIndex") or 1), _normalize_audio_tracks(payload.get("audioTracks")))
        assert_rocm_operation_succeeded()
        separate_failure = _recorded_separate_failure(separator)
        if separate_failure is not None:
            failure_exc, category, failure_detail = separate_failure
            separator._studio_separate_failure = None
            reuse = category == "local" and not rocm_worker_poisoned()
            if reuse:
                mark_request_reusable(True)
            return _emit_inference_error(failure_exc, task_id, detail=failure_detail)
        if Path(input_path).name not in {Path(name).name for name in success_files}:
            reuse = not rocm_worker_poisoned()
            if reuse:
                mark_request_reusable(True)
            return emit_error("INFERENCE_FAILED", getattr(separator, "_studio_track_failure", None) or
                              f"Separation did not produce outputs for {Path(input_path).name}", task_id=task_id)
        emit("task_stage", {"stage": "writing_output", "message": "Collecting outputs"}, task_id=task_id)
        task_output = resolve_pymss_output_dir(output_dir, success_files, input_path, save_as_folder)
        outputs = separator.studio_outputs()
        emit("task_done", {"files": [output["path"] for output in outputs], "outputs": outputs, "outputDir": str(Path(task_output).resolve()), "outputRoot": output_dir, "outputFormat": output_format}, task_id=task_id)
        reuse = True
        mark_request_reusable(True)
        return 0
    except RocmWorkerAbort as aborted:
        return _emit_inference_error(aborted.error, task_id)
    except Exception as exc:
        if isinstance(exc, OSError) and _refers_to_input(exc, input_path):
            reuse = not rocm_worker_poisoned()
            if reuse:
                mark_request_reusable(True)
            return _emit_input_error(exc, task_id)
        return _emit_inference_error(exc, task_id)
    finally:
        _release_separator(separator, reuse=reuse)
        cleanup.close()
