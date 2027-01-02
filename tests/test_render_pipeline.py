import hashlib
import os
import subprocess
import sys
import textwrap
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pytest

import build_v12

FRAME_BYTES = build_v12.W * build_v12.H * 3  # 6,220,800 bytes
WIPES = [
    (6.50, 6.75, "LIVE DIFFS."),
    (12.50, 12.75, "PARALLEL TASKS."),
    (18.50, 18.75, "SCHEDULED TASKS."),
    (24.00, 24.25, "1-CLICK SITES."),
]


def _make_synthetic_clips():
    """Create small deterministic RGB24 clip arrays matching 1280x752 shape."""
    rng = np.random.default_rng(42)
    clip_names = ["s1", "s2", "s3", "s4_tog", "s4_trig", "s5_build", "s5_prev"]
    clips = {}
    for idx, name in enumerate(clip_names):
        # 4 frames per clip is enough to exercise sample_clip without high RAM
        arr = rng.integers(0, 256, size=(4, 752, 1280, 3), dtype=np.uint8)
        arr[:, :20, :20, :] = (idx * 35) % 256
        clips[name] = arr
    return clips


@pytest.fixture(scope="module")
def synthetic_clips():
    return _make_synthetic_clips()


def test_get_render_workers_config(monkeypatch):
    monkeypatch.delenv("RENDER_WORKERS", raising=False)
    expected_default = max(1, min(os.cpu_count() or 1, 8))
    assert build_v12.get_render_workers() == expected_default

    monkeypatch.setenv("RENDER_WORKERS", "1")
    assert build_v12.get_render_workers() == 1

    monkeypatch.setenv("RENDER_WORKERS", "4")
    assert build_v12.get_render_workers() == 4

    monkeypatch.setenv("RENDER_WORKERS", "0")
    with pytest.raises(ValueError):
        build_v12.get_render_workers()

    monkeypatch.setenv("RENDER_WORKERS", "not_an_int")
    with pytest.raises(ValueError):
        build_v12.get_render_workers()


def test_thread_local_fonts_isolated_per_thread():
    results = []

    def _collect():
        f1 = build_v12._get_thread_fonts()
        f2 = build_v12._get_thread_fonts()
        assert f1 is f2
        return threading.get_ident(), id(f1["hero_wipe"])

    with ThreadPoolExecutor(max_workers=2) as pool:
        barrier = threading.Barrier(2)

        def _worker():
            barrier.wait(timeout=5)
            return _collect()

        futs = [pool.submit(_worker) for _ in range(2)]
        results = [f.result() for f in futs]

    assert results[0][0] != results[1][0]
    assert results[0][1] != results[1][1]


def test_render_frame_bytes_determinism_across_workers(synthetic_clips):
    """72-frame uniform sample across all 5 timeline branches must match byte-for-byte."""
    sample_indices = list(range(0, build_v12.TOTAL_FRAMES, 30))
    assert len(sample_indices) == 72

    # Verify a single frame size
    single = build_v12.render_frame_bytes(0, synthetic_clips, WIPES)
    assert isinstance(single, bytes)
    assert len(single) == FRAME_BYTES

    digests = {}
    for workers in (1, 2, 4):
        script = textwrap.dedent(
            """
            import hashlib, sys
            h = hashlib.sha256()
            total = 0
            while True:
                chunk = sys.stdin.buffer.read(65536)
                if not chunk:
                    break
                h.update(chunk)
                total += len(chunk)
            sys.stdout.write(f"{h.hexdigest()} {total}\\n")
            """
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", script],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        build_v12.render_frames_to_process(
            proc,
            synthetic_clips,
            WIPES,
            workers=workers,
            frame_indices=sample_indices,
        )
        out = proc.stdout.read().decode("utf-8").strip()
        proc.stdout.close()
        digest, total_str = out.split()
        assert int(total_str) == len(sample_indices) * FRAME_BYTES
        digests[workers] = digest

    assert digests[1] == digests[2] == digests[4]


@pytest.mark.parametrize("exit_code", [0, 2])
def test_stderr_over_256kib_with_15ms_backpressure_no_deadlock(synthetic_clips, exit_code):
    """Mock subprocess emits >256 KiB of stderr while reading stdin at 15 ms/frame."""
    num_frames = 12
    sample_indices = list(range(0, num_frames * 180, 180))
    script = textwrap.dedent(
        f"""
        import sys, time
        frame_sz = {FRAME_BYTES}
        # Emit >256 KiB of stderr up front and interleaved with frame reads
        payload = ("FFMPEG_WARN_LINE_" + "x" * 100 + "\\n").encode("ascii")
        # ~320 KiB total
        for i in range(2800):
            sys.stderr.buffer.write(payload)
            if i % 400 == 0:
                sys.stderr.buffer.flush()
        sys.stderr.buffer.write(b"FINAL_STDERR_MARKER_OK\\n")
        sys.stderr.buffer.flush()

        frames_read = 0
        while True:
            remaining = frame_sz
            eof = False
            while remaining > 0:
                chunk = sys.stdin.buffer.read(min(65536, remaining))
                if not chunk:
                    eof = True
                    break
                remaining -= len(chunk)
            if eof:
                break
            frames_read += 1
            time.sleep(0.015)

        sys.stderr.buffer.write(f"READ_FRAMES={{frames_read}}\\n".encode("ascii"))
        sys.stderr.buffer.flush()
        sys.exit({exit_code})
        """
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", script],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )

    if exit_code == 0:
        build_v12.render_frames_to_process(
            proc,
            synthetic_clips,
            WIPES,
            workers=2,
            frame_indices=sample_indices,
        )
    else:
        with pytest.raises(RuntimeError) as exc_info:
            build_v12.render_frames_to_process(
                proc,
                synthetic_clips,
                WIPES,
                workers=2,
                frame_indices=sample_indices,
            )
        msg = str(exc_info.value)
        assert f"FFmpeg failed ({exit_code})" in msg
        assert "FINAL_STDERR_MARKER_OK" in msg
        assert f"READ_FRAMES={num_frames}" in msg


def test_main_aborts_promptly_on_midstream_subprocess_kill(monkeypatch, synthetic_clips):
    """Killing the mock subprocess mid-stream causes main() to abort promptly with stderr."""
    monkeypatch.setenv("RENDER_WORKERS", "4")
    monkeypatch.setattr(build_v12, "load_clip_frames", lambda path, **kwargs: synthetic_clips["s1"])
    monkeypatch.setattr(build_v12, "detect_visual_foley", lambda clips: ([], [], [], []))
    monkeypatch.setattr(build_v12, "build_audio", lambda *args, **kwargs: None)

    mock_script = textwrap.dedent(
        f"""
        import sys
        frame_sz = {FRAME_BYTES}
        # Read 2 frames then fail with diagnostic stderr
        for _ in range(2):
            remaining = frame_sz
            while remaining > 0:
                chunk = sys.stdin.buffer.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
        sys.stderr.write("MOCK_FFMPEG_FATAL: encoder crashed mid-stream\\n")
        sys.stderr.flush()
        sys.exit(137)
        """
    )

    real_popen = subprocess.Popen

    def _fake_popen(cmd, **kwargs):
        return real_popen(
            [sys.executable, "-c", mock_script],
            stdin=subprocess.PIPE,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )

    monkeypatch.setattr(build_v12.subprocess, "Popen", _fake_popen)

    t0 = time.monotonic()
    with pytest.raises(RuntimeError) as exc_info:
        build_v12.main()
    elapsed = time.monotonic() - t0

    assert "MOCK_FFMPEG_FATAL: encoder crashed mid-stream" in str(exc_info.value)
    assert "137" in str(exc_info.value)
    # Must abort promptly rather than rendering all 2,160 frames
    assert elapsed < 15.0


def test_worker_exception_propagates_without_hang(monkeypatch, synthetic_clips):
    """An exception inside a worker thread stops I/O threads cleanly and propagates."""
    orig_render = build_v12.render_frame_bytes

    def _failing_render(fi, clips, wipes):
        if fi == 3:
            raise ValueError("synthetic worker failure on frame 3")
        return orig_render(fi, clips, wipes)

    monkeypatch.setattr(build_v12, "render_frame_bytes", _failing_render)

    sink_script = textwrap.dedent(
        """
        import sys
        while sys.stdin.buffer.read(65536):
            pass
        """
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", sink_script],
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )

    t0 = time.monotonic()
    with pytest.raises(ValueError, match="synthetic worker failure on frame 3"):
        build_v12.render_frames_to_process(
            proc,
            synthetic_clips,
            WIPES,
            workers=4,
            frame_indices=range(20),
        )
    assert time.monotonic() - t0 < 10.0
