"""Worker commands for the pymss Operation runtime (round 5).

``list_operations`` / ``describe_operation`` are quick one-shot queries.
``run_operation`` executes one operation with file-referenced inputs and
emits ``operation_result`` as its terminal event; progress events are optional.
"""

from __future__ import annotations

import math
import re
import shutil
import traceback
from pathlib import Path
from typing import Any

from worker_protocol import emit, emit_error
from worker_paths import normalize_output_dir
import worker_operation_metadata as operation_metadata


def _runtime():
    from worker_plugins import operation_runtime

    return operation_runtime()


def cmd_list_operations(payload: dict[str, Any]) -> int:
    try:
        runtime = _runtime()
        ops = runtime.list_operations()
        from worker_plugins import plugin_reports
        report = plugin_reports(runtime)
        emit(
            "operations_list",
            {
                "operations": ops,
                "plugins": report,
                "pymssOperationsAvailable": True,
            },
        )
        return 0
    except ImportError as exc:
        emit(
            "operations_list",
            {"operations": [], "plugins": [], "pymssOperationsAvailable": False, "error": str(exc)},
        )
        return 0
    except Exception as exc:  # noqa: BLE001
        return emit_error("OPERATIONS_LIST_FAILED", str(exc), traceback.format_exc())


def cmd_describe_operation(payload: dict[str, Any]) -> int:
    operation_id = str(payload.get("operation") or "").strip()
    if not operation_id:
        return emit_error("OPERATION_INVALID", "Missing operation id")
    try:
        context = operation_metadata.capture_context(operation_id)
        spec = operation_metadata.cached_description(context, operation_id) if payload.get("refresh") is not True else None
        if spec is None:
            runtime = _runtime()
            actual = runtime.describe_operation(operation_id)
            operation_metadata.remember_description(context, actual)
            spec = operation_metadata.with_digest(actual)
        emit("operation_spec", spec)
        return 0
    except ImportError as exc:
        return emit_error("OPERATIONS_UNAVAILABLE", str(exc))
    except Exception as exc:  # noqa: BLE001
        return emit_error("OPERATION_DESCRIBE_FAILED", str(exc), traceback.format_exc())


def _resolve_input(value: Any) -> Any:
    """Convert a JSON input descriptor into a Python-side value.

    ``{"kind": "file", "path": ...}`` loads through pymss.audio_io so the
    operation receives a real AudioArtifact-shaped input (channel-first
    float32 + sample rate). Numbers/strings pass through unchanged.
    """
    if isinstance(value, dict) and value.get("kind") == "file":
        from pymss.audio_io import load_audio

        audio, sr, layout = load_audio(str(value["path"]), sr=None, mono=False, return_layout=True)
        import numpy as np

        from pymss.graph.core import AudioArtifact

        arr = np.asarray(audio, dtype=np.float32)
        return AudioArtifact(arr, int(sr), source_path=str(value["path"]), channel_layout=layout)
    return value


_INPUT_STEM_LIMIT = 40
_ACTION_LIMIT = 24
# Device names Windows reserves regardless of the extension.
_RESERVED_NAME = re.compile(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])")


def _output_stem(operation_id: str, input_specs: dict[str, Any], raw_inputs: dict[str, Any]) -> str:
    """Name saved outputs after the first input file and the operation.

    The input and operation parts are shortened so that the output names that
    follow them stay within the saved file name limit.
    """
    action = operation_id.rsplit(".", 1)[-1][:_ACTION_LIMIT]
    for name, port in input_specs.items():
        value = raw_inputs.get(name)
        if isinstance(value, dict) and value.get("kind") == "file":
            value = value.get("path")
        elif not (isinstance(port, dict) and port.get("type") == "file"):
            continue
        if isinstance(value, str) and Path(value).stem:
            return f"{Path(value).stem[:_INPUT_STEM_LIMIT].rstrip(' .')}_{action}"
    return action


def _serialize_output(stem: str, value: Any, output_dir: Path) -> Any:
    """Best-effort JSON-safe conversion of one output; ``stem`` names saved audio."""
    import numpy as np

    from pymss.graph.core import AudioArtifact

    try:
        from pymss.operations.files import FileArtifact
    except ImportError:
        FileArtifact = None  # Existing pymss v2 runtimes do not expose file artifacts.
    if FileArtifact is not None and isinstance(value, FileArtifact):
        return value.to_dict()

    if isinstance(value, AudioArtifact):
        from pymss.plugins.kit import materialize_audio, render_output

        filename = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", str(stem))[:96].rstrip(" .") or "output"
        if _RESERVED_NAME.fullmatch(filename):
            filename = f"{filename}_output"
        # Materialize the current float samples with their channel layout, then
        # publish atomically without replacing a previous operation's output.
        with materialize_audio(value) as temporary:
            path = render_output(
                output_dir / f"{filename}.wav",
                lambda target: shutil.copyfile(temporary, target),
            )
        return {"kind": "audio_file", "path": str(path), "sampleRate": value.sample_rate}
    if isinstance(value, np.generic):
        value = value.item()
    if isinstance(value, float) and not math.isfinite(value):
        # Silence can legitimately measure -inf LUFS. JSON has no non-finite
        # numbers, so preserve the meaning without breaking the native bridge.
        value = "NaN" if math.isnan(value) else "Infinity" if value > 0 else "-Infinity"
    if value is None or isinstance(value, (str, int, float, bool)):
        return {"kind": "scalar", "value": value}
    if isinstance(value, np.ndarray):
        return {"kind": "array", "shape": list(value.shape), "dtype": str(value.dtype)}
    if isinstance(value, dict):
        children = {k: _serialize_output(f"{stem}_{k}", v, output_dir) for k, v in value.items()}
        return {"kind": "object", "value": {k: child.get("value", child) for k, child in children.items()}}
    if isinstance(value, (list, tuple)):
        children = [_serialize_output(f"{stem}_{index}", item, output_dir) for index, item in enumerate(value)]
        return {"kind": "array", "value": [child.get("value", child) for child in children]}
    if isinstance(value, Path):
        return {"kind": "scalar", "value": str(value)}
    return {"kind": "opaque", "value": str(value)}


def cmd_run_operation(payload: dict[str, Any]) -> int:
    operation_id = str(payload.get("operation") or "").strip()
    request_id = str(payload.get("requestId") or "").strip() or None
    if not operation_id:
        return emit_error("OPERATION_INVALID", "Missing operation id", request_id=request_id)
    params = payload.get("params")
    if params is None:
        params = {}
    if not isinstance(params, dict):
        return emit_error("OPERATION_INVALID", "params must be an object", request_id=request_id)
    raw_inputs = payload.get("inputs")
    if raw_inputs is None:
        raw_inputs = {}
    if not isinstance(raw_inputs, dict):
        return emit_error("OPERATION_INVALID", "inputs must be an object", request_id=request_id)
    expected_digest = payload.get("expectedSpecDigest")
    if expected_digest is not None and (not isinstance(expected_digest, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_digest)):
        return emit_error("OPERATION_INVALID", "expectedSpecDigest must be a SHA-256 digest", request_id=request_id)

    try:
        runtime = _runtime()
        try:
            spec = runtime.describe_operation(operation_id)
            from worker_plugins import validate_operation
            validate_operation(runtime, operation_id)
        except Exception as exc:  # noqa: BLE001
            # Static descriptions may outlive a provider that failed to load.
            # Distinguish availability from failures inside a running operation.
            code = getattr(exc, "code", None)
            return emit_error(
                code if isinstance(code, str) else "OPERATION_UNAVAILABLE",
                str(exc), traceback.format_exc(), request_id=request_id, recoverable=True,
                extra={"operation": operation_id},
            )
        if expected_digest is not None:
            actual_digest = operation_metadata.spec_digest(spec)
            if actual_digest != expected_digest:
                return emit_error(
                    "OPERATION_SPEC_CHANGED", "The operation definition changed. Review its parameters and try again.",
                    request_id=request_id, recoverable=True,
                    extra={"operation": operation_id, "expectedSpecDigest": expected_digest, "actualSpecDigest": actual_digest},
                )
        output_dir = Path(normalize_output_dir(payload.get("outputDir")))
        input_specs = spec.get("inputs", {})
        inputs = {
            name: _resolve_input(value) if str(input_specs.get(name, {}).get("type", "")).lower() == "audio" else value
            for name, value in raw_inputs.items()
        }

        from pymss.operations import OperationContext
        try:
            from pymss.operations.host_services import ReadonlyHost
        except ImportError:
            host_options = {}
        else:
            host_options = {"host_request": ReadonlyHost("studio-worker", operation_id)}

        def _progress(fraction, message="", event=None):
            # Kernel completion precedes output saving; the result event completes the task.
            emit("operation_progress", {
                "operation": operation_id,
                "fraction": min(0.99, float(fraction)),
                "message": str(message or ""),
                **({"event": event} if event is not None else {}),
            }, request_id=request_id)

        output_dir.mkdir(parents=True, exist_ok=True)
        result = runtime.run(
            operation_id,
            inputs=inputs,
            params=params,
            context=OperationContext(workdir=str(output_dir), progress=_progress, **host_options),
        )
        from pymss.graph.core import AudioArtifact

        stem = _output_stem(operation_id, input_specs, raw_inputs)
        audio_outputs = [name for name, value in result.items() if isinstance(value, AudioArtifact)]
        serialized = {
            name: _serialize_output(stem if audio_outputs == [name] else f"{stem}_{name}", value, output_dir)
            for name, value in result.items()
        }
        emit("operation_result", {
            "operation": operation_id,
            "outputs": serialized,
            "outputDir": str(output_dir),
        }, request_id=request_id)
        return 0
    except ImportError as exc:
        return emit_error("OPERATIONS_UNAVAILABLE", str(exc), request_id=request_id)
    except Exception as exc:  # noqa: BLE001
        code = getattr(exc, "code", None)
        metadata = getattr(exc, "extra", None)
        metadata = metadata if isinstance(metadata, dict) else {}
        return emit_error(
            code if isinstance(code, str) else "OPERATION_FAILED",
            str(exc),
            traceback.format_exc(),
            request_id=request_id,
            recoverable=getattr(exc, "recoverable", False) is True,
            extra={"operation": operation_id, **metadata},
        )
