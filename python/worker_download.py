from __future__ import annotations

import inspect
import os
import shutil
import tempfile
import threading
import time
import traceback
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from uuid import uuid4

import yaml

from worker_file_publish import publish_file_once
from worker_models import (
    CATALOG_CONFIG_STAGING_PREFIX,
    auxiliary_paths_for,
    catalog_config_operation,
    catalog_config_revision,
    catalog_config_staging_lock,
    config_path_for,
    effective_source_for,
    get_any_model_entry,
    is_user_model_entry,
    list_catalog_models,
    model_root,
    model_path_for,
    model_to_dict,
    supports_catalog_config_sync,
)
from worker_protocol import emit, emit_error
from worker_proxy import effective_proxy_url
from worker_runtime_lock import runtime_lock


_UNFETCHED_FILE_INDEX = object()


def _emit_download_log(task_id: str | None, level: str, message: str, **extra: Any) -> None:
    payload: dict[str, Any] = {"level": level, "message": message}
    payload.update(extra)
    emit("download_log", payload, task_id=task_id)


def _safe_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _normalize_download_method(value: Any) -> str:
    return "urllib" if str(value or '').strip().lower() == "urllib" else "aria2c"


def _should_fallback_from_aria2_error(exc: Exception) -> bool:
    message = str(exc).lower()
    return "aria2c" in message or "ossl_provider" in message or "provider_load" in message


def _catalog_size_and_hash(entry: Any, relpath: str) -> tuple[int | None, str]:
    if relpath != getattr(entry, "relpath", None):
        return None, ""
    size = getattr(entry, "size_bytes", 0)
    return (size if isinstance(size, int) and size > 0 else None), getattr(entry, "sha256", "") or ""


def _validate_config_link(path: Path) -> None:
    if path.is_symlink() and (not path.is_file() or not path.stat().st_size):
        raise OSError(f"Model configuration symlink must point to a non-empty file: {path}")


def _can_reuse_file(pymss_download: Any, entry: Any, relpath: str, dest: Path,
                    size: int | None, digest: str, *, verify: bool, endpoint: str | None, force: bool = False) -> bool:
    if relpath == getattr(entry, "config_relpath", None) and dest.is_file() and dest.stat().st_size:
        if not force or dest.is_symlink():
            return True
        # A force download can repair a truncated config, but must preserve valid local edits.
        try:
            document = yaml.compose(dest.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)
        except (UnicodeError, yaml.YAMLError):
            return False
        return isinstance(document, yaml.MappingNode) and bool(document.value)
    if force:
        return False
    secondary = bool(getattr(entry, "relpath", None)) and relpath != entry.relpath
    if verify and endpoint is None and size is None and not digest and not secondary:
        return False
    return (dest.is_file() and dest.stat().st_size > 0
            and pymss_download._already_valid(dest, size, digest))


def _cached_model_is_usable(pymss_download: Any, entry: Any, files: list[tuple[str, Path]]) -> bool:
    primary = getattr(entry, "relpath", None)
    if not primary or not any(relpath == primary for relpath, _ in files):
        return False
    return all(_can_reuse_file(pymss_download, entry, relpath, dest,
                               *_catalog_size_and_hash(entry, relpath), verify=True, endpoint=None)
               for relpath, dest in files)


def _download_file_index(pymss_download: Any, entry: Any, files: list[tuple[str, Path]], *,
                         source: str, endpoint: str | None, verify: bool, force: bool,
                         timeout: int, proxy: str | None, task_id: str | None,
                         verify_remote: bool = False,
                         file_index: Any = _UNFETCHED_FILE_INDEX) -> Any:
    # Check before resolving a remote index or transferring the (usually much larger) weights.
    for relpath, dest in files:
        if relpath == getattr(entry, "config_relpath", None):
            _validate_config_link(dest)
    if not verify or endpoint is not None:
        return None
    if file_index is not _UNFETCHED_FILE_INDEX:
        return file_index
    if not force and _cached_model_is_usable(pymss_download, entry, files):
        return None
    if not verify_remote or source != "modelscope":
        return None
    try:
        return pymss_download.fetch_modelscope_file_index(timeout=timeout, proxy=proxy)
    except (OSError, ValueError) as exc:
        _emit_download_log(task_id, "warning", f"File index unavailable ({type(exc).__name__}); using catalog metadata")
    return None


def _expected_file_metadata(pymss_download: Any, entry: Any, relpath: str, index: Any, *,
                            verify: bool, endpoint: str | None) -> tuple[Any, Any]:
    if not verify or endpoint is not None:
        return pymss_download._expected_size_and_hash(relpath, None)
    size, digest = pymss_download._expected_size_and_hash(relpath, index)
    if relpath == getattr(entry, "config_relpath", None):
        # A newer remote YAML and the catalog can describe different revisions.
        if size is not None or digest:
            return size, digest
        size = getattr(entry, "config_size_bytes", 0)
        return (size if type(size) is int and size > 0 else None), getattr(entry, "config_sha256", "") or ""
    local_size, local_digest = _catalog_size_and_hash(entry, relpath)
    if not digest and local_digest:
        digest = local_digest
    return (size if size is not None else local_size), digest


def _download_file_with_aria2_env(
    pymss_download: Any,
    download_file: Any,
    url: str,
    dest: Path,
    expected_size: Any,
    expected_sha256: Any,
    download_kwargs: dict[str, Any],
) -> None:
    overrides = {}
    if getattr(pymss_download, "ARIA2C_PATH", None):
        openssl_conf = os.environ.get("PYMSS_STUDIO_OPENSSL_CONF")
        openssl_modules = os.environ.get("PYMSS_STUDIO_OPENSSL_MODULES")
        if openssl_conf:
            overrides["OPENSSL_CONF"] = openssl_conf
        if openssl_modules:
            overrides["OPENSSL_MODULES"] = openssl_modules
    previous = {name: os.environ.get(name) for name in overrides}
    try:
        for name, value in overrides.items():
            os.environ[name] = value
        download_file(url, dest, expected_size, expected_sha256, **download_kwargs)
    finally:
        for name, value in previous.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def files_for_studio_model(model_name: str, model_dir: str | None = None) -> tuple[Any, list[tuple[str, Path]]]:
    entry = get_any_model_entry(model_name)
    if is_user_model_entry(entry):
        raise ValueError(f"User-registered model {model_name!r} is local-only and cannot be downloaded")
    files = [(str(entry.relpath), model_path_for(entry, model_dir))]
    config_path = config_path_for(entry, model_dir)
    if entry.config_relpath and config_path is not None:
        files.append((str(entry.config_relpath), config_path))
    files.extend((str(relpath), path) for relpath, path in zip(entry.auxiliary_relpaths, auxiliary_paths_for(entry, model_dir)))
    return entry, files


@contextmanager
def _stage_catalog_config(parent: Path) -> Iterator[Path]:
    directory = parent / f"{CATALOG_CONFIG_STAGING_PREFIX}{uuid4().hex}"
    lock_path = catalog_config_staging_lock(directory)
    try:
        with runtime_lock(lock_path):
            directory.mkdir()
            try:
                yield directory
            finally:
                shutil.rmtree(directory)
    finally:
        try:
            lock_path.unlink(missing_ok=True)
        except PermissionError as exc:
            # A scanner's handle can keep this unique marker open on Windows.
            if getattr(exc, "winerror", None) != 32:
                raise


def _catalog_config_entries(directory: str):
    seen: set[Path] = set()
    for entry in list_catalog_models(supported=True):
        if effective_source_for(entry) != "catalog" or not entry.config_sha256 or not entry.legacy_config_sha256:
            continue
        path = config_path_for(entry, directory)
        if path is not None and path not in seen:
            seen.add(path)
            yield entry, path


def cmd_prepare_catalog_configs(payload: dict[str, Any]) -> int:
    """Fetch updates under shared runtime access, without changing any installed YAML."""
    from pymss import model_download

    if not supports_catalog_config_sync():
        emit("catalog_configs_prepared", {"unsupported": True})
        return 0
    directory = str(model_root(payload.get("modelDir") or None))
    source = payload.get("source") or "modelscope"
    proxy = effective_proxy_url()
    prepare_pymss_download(model_download, None, download_method="urllib")
    pending = {}
    counts = {"updated": 0, "custom": 0, "current": 0, "failed": 0}
    consecutive_failures = 0
    for entry, path in _catalog_config_entries(directory):
        if not path.is_file():
            continue
        try:
            status, original = model_download.prepare_catalog_config(
                entry, directory, payload["stagingDir"], source=source, proxy=proxy,
            )
        except (OSError, model_download.DownloadError) as exc:
            counts["failed"] += 1
            _emit_download_log(None, "warning", f"Configuration update failed for {entry.name}: {exc}")
            consecutive_failures += 1
            if consecutive_failures >= 3:
                counts["interrupted"] = True
                break
            continue
        if status == "prepared":
            consecutive_failures = 0
            pending[entry.config_relpath] = original
        elif status in counts:
            counts[status] += 1
    emit("catalog_configs_prepared", {**counts, "pending": pending, "directory": directory})
    return 0


def cmd_sync_catalog_configs(payload: dict[str, Any]) -> int:
    """Only the local commit phase runs with exclusive access."""
    from pymss import model_download

    if not supports_catalog_config_sync():
        emit("catalog_configs_synced", {"unsupported": True})
        return 0
    plan = payload["plan"]
    pending = plan.pop("pending")
    directory = plan.pop("directory")
    for entry, path in _catalog_config_entries(directory):
        original = pending.pop(entry.config_relpath, None)
        if not original:
            continue
        try:
            with catalog_config_operation(path):
                status = model_download.publish_catalog_config(entry, directory, payload["stagingDir"], original)
        except (OSError, model_download.DownloadError) as exc:
            _emit_download_log(None, "warning", f"Configuration publication failed for {entry.name}: {exc}")
            status = "failed"
        plan[status if status in plan else "failed"] += 1
    plan["failed"] += len(pending)
    emit("catalog_configs_synced", plan)
    return 0


def ensure_catalog_config(entry: Any, model_dir: str | None, source: str) -> None:
    """Fetch only the catalog YAML when the user asks to read inherited parameters."""
    if is_user_model_entry(entry) or not entry.config_relpath:
        raise ValueError("This model does not have a downloadable catalog configuration")
    path = config_path_for(entry, model_dir)
    if path is None:
        return
    with catalog_config_operation(path) as revision_path:
        _validate_config_link(path)
        if path.is_file():
            return
        revision = catalog_config_revision(revision_path)
    from pymss import model_download
    from worker_models import load_parameter_resolution

    path.parent.mkdir(parents=True, exist_ok=True)
    with _stage_catalog_config(path.parent) as directory:
        staged = directory / path.name
        prepare_pymss_download(model_download, None, download_method="urllib")
        download_studio_model(model_download, entry.name, [(entry.config_relpath, staged)],
                              source=source, proxy=effective_proxy_url(), entry=entry)
        if not load_parameter_resolution(entry.model_type, staged, model_path_for(entry, model_dir)):
            raise ValueError("No inference parameter metadata in the downloaded model configuration")
        with catalog_config_operation(path) as revision_path:
            if catalog_config_revision(revision_path) != revision:
                raise ValueError("Model files were deleted during configuration download")
            # Another editor or the model downloader may have completed first. Keep that file.
            try:
                publish_file_once(staged, path)
            except FileExistsError:
                pass


def download_studio_model(
    pymss_download: Any,
    model_name: str,
    files: list[tuple[str, Path]],
    *,
    source: str = "modelscope",
    endpoint: str | None = None,
    verify: bool = True,
    force: bool = False,
    timeout: int = 30,
    progress_callback: Any = None,
    proxy: str | None = None,
    task_id: str | None = None,
    verify_remote: bool = False,
    file_index: Any = _UNFETCHED_FILE_INDEX,
    entry: Any = None,
) -> dict[str, Any]:
    """Download studio-resolved files through pymss's downloader.

    pymss 2.1.1+ takes a resolved ``proxy`` URL and routes both its aria2c and
    urllib downloaders through it (SOCKS forces the urllib path inside pymss),
    so the worker passes the studio proxy setting straight through instead of
    patching aria2c command lines or the socket layer.
    """
    remote_url = pymss_download.remote_url
    download_file = pymss_download._download_file
    index = _download_file_index(pymss_download, entry, files, source=source, endpoint=endpoint,
                                 verify=verify, force=force, timeout=timeout, proxy=proxy,
                                 task_id=task_id, verify_remote=verify_remote, file_index=file_index)
    downloaded: list[str] = []
    skipped: list[str] = []

    for relpath, dest in files:
        expected_size, expected_sha256 = _expected_file_metadata(
            pymss_download, entry, relpath, index, verify=verify, endpoint=endpoint,
        )
        if _can_reuse_file(pymss_download, entry, relpath, dest, expected_size,
                           expected_sha256, verify=verify, endpoint=endpoint, force=force):
            skipped.append(str(dest))
            continue
        if force and relpath == getattr(entry, "config_relpath", None) and dest.is_file() and dest.stat().st_size:
            with tempfile.NamedTemporaryFile(dir=dest.parent, prefix=dest.name + ".", suffix=".bak", delete=False) as backup:
                backup.write(dest.read_bytes())
        download_kwargs: dict[str, Any] = {"timeout": timeout}
        download_file_params = inspect.signature(download_file).parameters
        if "progress_callback" in download_file_params:
            download_kwargs["progress_callback"] = progress_callback
            if progress_callback is not None:
                file_done = 0

                def on_file_progress(done: int, total: int, message: str) -> None:
                    nonlocal file_done
                    # Retrying this file must not look like a new file to the model adapter.
                    file_done = max(file_done, done)
                    try:
                        progress_callback(file_done, total, message)
                    except Exception:
                        # Match pymss's callback isolation; BaseException cancellation still propagates.
                        pass

                download_kwargs["progress_callback"] = on_file_progress
                # This is the actual file boundary, even if the downloader's first
                # callback already contains bytes. Retrying below keeps this wrapper.
                on_file_progress(0, int(expected_size or 0), relpath)
        if "proxy" in download_file_params:
            download_kwargs["proxy"] = proxy
        url = remote_url(relpath, source=source, endpoint=endpoint)
        try:
            _download_file_with_aria2_env(pymss_download, download_file, url, dest, expected_size, expected_sha256, download_kwargs)
        except Exception as exc:
            if not getattr(pymss_download, "ARIA2C_PATH", None) or not _should_fallback_from_aria2_error(exc):
                raise
            pymss_download.ARIA2C_PATH = None
            _emit_download_log(task_id, "warning", f"aria2c failed; retrying with urllib: {exc}")
            _download_file_with_aria2_env(pymss_download, download_file, url, dest, expected_size, expected_sha256, download_kwargs)
        downloaded.append(str(dest))

    return {"downloaded": downloaded, "skipped": skipped}


def _pymss_reports_progress(download_model: Any) -> bool:
    """Whether the installed pymss can report download progress to its caller.

    The callback landed in pymss after this app shipped, so the version actually installed in a
    runtime environment may predate it. Passing an argument it does not accept would raise
    TypeError and fail the download outright, which is a much worse outcome than a coarse bar.
    """
    try:
        return "progress_callback" in inspect.signature(download_model).parameters
    except (TypeError, ValueError):
        return False


def prepare_pymss_download(
    pymss_download: Any,
    task_id: str | None,
    download_model: Any | None = None,
    download_method: str = "aria2c",
) -> None:
    """Prepare pymss's downloader for this worker process.

    This is shared by the model-library download command and the automatic download path used
    before separation. Proxy routing lives in pymss itself (2.1.1+: an explicit ``proxy=``
    argument on the download calls), so what remains here is the downloader selection and the
    stdout-protocol guard for aria2c progress reporting.
    """
    if _normalize_download_method(download_method) == "urllib":
        pymss_download.ARIA2C_PATH = None
        _emit_download_log(task_id, "info", "Downloading via urllib by user setting")
        return

    legacy_aria2 = (
        download_model is not None
        and not _pymss_reports_progress(download_model)
        and getattr(pymss_download, "ARIA2C_PATH", None)
    )
    if legacy_aria2:
        pymss_download.ARIA2C_PATH = None
        _emit_download_log(
            task_id,
            "warning",
            "Installed pymss cannot report aria2c progress safely; downloading via urllib instead",
        )


def _watch_download_progress(
    *,
    files: list[tuple[str, Path]],
    expected_sizes: dict[str, int],
    already_done: set[str],
    stop: threading.Event,
    emit_progress: Any,
    count_partial_bytes: bool,
) -> None:
    """Report progress by watching the files pymss is writing.

    Used when the installed pymss cannot report progress itself. What it does guarantee is where
    the bytes land — files_for_studio_model names every destination, and a partial download sits
    beside it as `<dest>.part`. Sampling those sizes gives a percentage without reaching into how
    the transfer is done.

    `count_partial_bytes` says whether the partial file's size means anything yet. It only does
    when the downloader grows the file as bytes arrive, which urllib does and aria2 does not:
    aria2 preallocates, so the file reaches its full size in the first second and a bar built on
    it would jump to 100% and sit there for the rest of the download. Counting whole files is
    coarse, but it never claims to be finished when it is not.
    """
    poll_interval = 0.4
    # Rate over a short trailing window: an average over the whole transfer barely moves once a
    # large file is underway, which is useless for telling a slow connection from a stalled one.
    window_started_at = time.monotonic()
    window_start_bytes = -1
    # Held across iterations: the window only closes every few polls, and a rate recomputed from
    # scratch each time would report zero on every poll in between.
    speed = 0.0
    sizes = [expected_sizes.get(str(dest), 0) for _relpath, dest in files]
    total_sum = sum(sizes) if all(size > 0 for size in sizes) else 0

    while not stop.is_set():
        downloaded_by_file: dict[str, int] = {}
        completed = 0
        for _relpath, dest in files:
            key = str(dest)
            if key in already_done:
                size = expected_sizes.get(key, 0) or (dest.stat().st_size if dest.is_file() else 0)
                downloaded_by_file[key] = size
                completed += 1
                continue
            if dest.is_file():
                downloaded_by_file[key] = dest.stat().st_size
                completed += 1
                continue
            if not count_partial_bytes:
                downloaded_by_file[key] = 0
                continue
            partial = dest.with_name(dest.name + ".part")
            try:
                downloaded_by_file[key] = partial.stat().st_size if partial.is_file() else 0
            except OSError:
                downloaded_by_file[key] = 0

        downloaded_sum = sum(downloaded_by_file.values())
        now = time.monotonic()
        elapsed = now - window_started_at
        if window_start_bytes < 0:
            window_start_bytes = downloaded_sum
        elif elapsed >= 0.8:
            speed = max(0.0, (downloaded_sum - window_start_bytes) / elapsed)
            window_started_at = now
            window_start_bytes = downloaded_sum

        emit_progress(
            downloaded_bytes=downloaded_sum,
            total_bytes=total_sum,
            completed_files=completed,
            speed_bytes_per_second=speed,
        )
        stop.wait(poll_interval)


def _make_pymss_progress_adapter(
    *,
    skipped_bytes: int,
    skipped_files: int,
    total_bytes: int,
    emit_progress: Any,
) -> Any:
    """Turn pymss's per-file callback into one figure for the whole model.

    pymss reports bytes for the file it is currently working on and does not say which file that
    is. It does work through them one at a time, so a count that drops is the signal that one
    finished and the next began — enough to keep a running total without matching names. Files
    that were already valid never produce a callback at all, so their bytes seed the total.
    """
    finished_bytes = skipped_bytes
    finished_files = skipped_files
    current_done = 0
    # Rate over a short trailing window: an average over the whole transfer barely moves once a
    # large file is underway, which is useless for telling a slow connection from a stalled one.
    window_started_at = time.monotonic()
    window_start_bytes = skipped_bytes
    speed = 0.0

    def on_progress(done: int, _total: int, _message: str) -> None:
        nonlocal finished_bytes, finished_files, current_done
        nonlocal window_started_at, window_start_bytes, speed

        if done < current_done:
            finished_bytes += current_done
            finished_files += 1
        current_done = done
        downloaded = finished_bytes + current_done

        now = time.monotonic()
        elapsed = now - window_started_at
        if elapsed >= 0.8:
            speed = max(0.0, (downloaded - window_start_bytes) / elapsed)
            window_started_at = now
            window_start_bytes = downloaded

        emit_progress(
            downloaded_bytes=downloaded,
            total_bytes=total_bytes,
            completed_files=finished_files,
            speed_bytes_per_second=speed,
        )

    return on_progress


def cmd_download_model(payload: dict[str, Any]) -> int:
    """Download a model.

    Studio resolves the files so local Debug catalog entries download to the same paths that the
    model page and inference use. The transfer itself still uses pymss's downloader helpers.
    """
    model_name = payload.get("model")
    if not model_name:
        return emit_error("MODEL_NOT_FOUND", "Missing model name")

    task_id = payload.get("taskId") or f"download_{model_name}"
    model_dir = payload.get("modelDir") or None
    source = payload.get("source") or "modelscope"
    download_method = _normalize_download_method(payload.get("downloadMethod"))
    endpoint = payload.get("endpoint") or None
    force = bool(payload.get("force", False))
    verify_remote = bool(payload.get("verifyRemote", False))
    timeout = _safe_int(payload.get("timeout"), 30)

    try:
        from pymss import model_download as pymss_model_download  # type: ignore
        from pymss.model_download import (  # type: ignore
            download_model,
        )
    except Exception as exc:
        return emit_error("PYMSS_IMPORT_FAILED", str(exc), traceback.format_exc(), task_id=task_id)

    stop_watching = threading.Event()
    watcher: threading.Thread | None = None
    try:
        prepare_pymss_download(pymss_model_download, task_id, download_model, download_method)

        entry, files = files_for_studio_model(model_name, model_dir)
        total_files = max(1, len(files))
        emit("download_started", {
            "model": entry.name,
            "source": source,
            "force": force,
            "totalFiles": total_files,
            "completedFiles": 0,
            "progress": 0,
        }, task_id=task_id)
        emit("download_stage", {"stage": "resolving_files", "progress": 0}, task_id=task_id)

        index = _download_file_index(pymss_model_download, entry, files, source=source, endpoint=endpoint,
                                     verify=True, force=force, timeout=timeout, proxy=effective_proxy_url(),
                                     task_id=task_id, verify_remote=verify_remote)

        expected_sizes: dict[str, int] = {}
        already_done: set[str] = set()
        for relpath, dest in files:
            expected_size, expected_sha256 = _expected_file_metadata(
                pymss_model_download, entry, relpath, index, verify=True, endpoint=endpoint,
            )
            expected_sizes[str(dest)] = int(expected_size or 0)
            if _can_reuse_file(pymss_model_download, entry, relpath, dest, expected_size,
                               expected_sha256, verify=True, endpoint=endpoint, force=force):
                already_done.add(str(dest))
                if not expected_sizes[str(dest)]:
                    expected_sizes[str(dest)] = dest.stat().st_size
            _emit_download_log(
                task_id,
                "info",
                f"[{len(expected_sizes)}/{total_files}] {relpath}"
                + (f", {expected_size / 1048576:.1f} MB" if expected_size else ""),
            )

        last_emitted_progress = -1
        last_emitted_files = -1
        last_emitted_metrics: tuple[int, int, float] | None = None
        last_emitted_at = 0.0

        def emit_progress(
            *,
            downloaded_bytes: int,
            total_bytes: int,
            completed_files: int,
            speed_bytes_per_second: float,
            force: bool = False,
        ) -> None:
            nonlocal last_emitted_progress, last_emitted_files, last_emitted_metrics, last_emitted_at
            if total_bytes > 0:
                progress = min(95, int(downloaded_bytes / total_bytes * 95))
            else:
                progress = min(95, int((completed_files / total_files) * 95))
            metrics = (downloaded_bytes, total_bytes, speed_bytes_per_second)
            now = time.monotonic()
            # Without a known total, byte/speed labels change even when the bar does not.
            # Sample those changes once a second; bar and file transitions remain immediate.
            if progress == last_emitted_progress and completed_files == last_emitted_files:
                if metrics == last_emitted_metrics or (not force and now - last_emitted_at < 1.0):
                    return
            last_emitted_progress = progress
            last_emitted_files = completed_files
            last_emitted_metrics = metrics
            last_emitted_at = now
            emit("download_progress", {
                "model": entry.name,
                "completedFiles": completed_files,
                "totalFiles": total_files,
                "aggregateDownloadedBytes": downloaded_bytes,
                "aggregateTotalBytes": total_bytes,
                "speedBytesPerSecond": speed_bytes_per_second,
                "progress": progress,
            }, task_id=task_id)

        emit("download_stage", {
            "stage": "downloading_files",
            "progress": 0,
            "message": "Downloading model files",
        }, task_id=task_id)

        # Where the progress numbers come from depends on what the installed pymss can tell us.
        # Asking it directly is exact; watching the files it writes is a fallback, and how much
        # that fallback can say depends on which downloader pymss picks.
        progress_callback = None
        if _pymss_reports_progress(download_model):
            progress_callback = _make_pymss_progress_adapter(
                skipped_bytes=sum(expected_sizes.get(key, 0) for key in already_done),
                skipped_files=len(already_done),
                total_bytes=sum(expected_sizes.values()) if all(size > 0 for size in expected_sizes.values()) else 0,
                emit_progress=emit_progress,
            )
        else:
            uses_aria2 = bool(getattr(pymss_model_download, "ARIA2C_PATH", None))
            watcher = threading.Thread(
                target=_watch_download_progress,
                kwargs={
                    "files": files,
                    "expected_sizes": expected_sizes,
                    "already_done": already_done,
                    "stop": stop_watching,
                    "emit_progress": emit_progress,
                    "count_partial_bytes": not uses_aria2,
                },
                daemon=True,
            )
            watcher.start()

        result = download_studio_model(
            pymss_model_download,
            model_name,
            files,
            source=source,
            endpoint=endpoint,
            force=force,
            timeout=timeout,
            progress_callback=progress_callback,
            proxy=effective_proxy_url(),
            task_id=task_id,
            verify_remote=verify_remote,
            file_index=index,
            entry=entry,
        )
        settled_bytes = sum(expected_sizes.get(str(dest), 0) or dest.stat().st_size for _relpath, dest in files)
    except KeyError as exc:
        # An unknown model name is the caller's mistake, not a transfer failure, and the UI tells
        # the two apart by this code.
        return emit_error("MODEL_NOT_FOUND", str(exc), task_id=task_id)
    except Exception as exc:
        return emit_error("MODEL_DOWNLOAD_FAILED", str(exc), traceback.format_exc(), task_id=task_id)
    finally:
        stop_watching.set()
        if watcher is not None:
            watcher.join(timeout=2)

    # A file is only known to be finished once the next one starts, so the last file of the set
    # is still counted as in flight when the call returns. Settle the count before the UI reads
    # it for the last time.
    emit_progress(
        downloaded_bytes=settled_bytes,
        total_bytes=settled_bytes,
        completed_files=total_files,
        speed_bytes_per_second=0.0,
        force=True,
    )

    downloaded = [str(item) for item in (result.get("downloaded") or [])]
    skipped = [str(item) for item in (result.get("skipped") or [])]
    emit("download_stage", {
        "stage": "verifying",
        "progress": 97,
        "message": "Verifying downloaded files",
    }, task_id=task_id)
    emit("download_done", {
        "model": entry.name,
        "downloaded": downloaded,
        "skipped": skipped,
        "modelDir": str(model_root(model_dir)),
        "modelInfo": model_to_dict(entry, model_dir, include_local_state=True),
        "source": effective_source_for(entry),
        "progress": 100,
    }, task_id=task_id)
    return 0
