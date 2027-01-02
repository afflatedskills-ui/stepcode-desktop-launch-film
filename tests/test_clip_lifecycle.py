import gc
import hashlib
import os
import stat
import subprocess
import sys
import textwrap
import threading
import time
import weakref
from pathlib import Path

import numpy as np
import pytest

import build_v12

FRAME_BYTES = build_v12.W * build_v12.H * 3
WIPES = [
    (6.50, 6.75, "LIVE DIFFS."),
    (12.50, 12.75, "PARALLEL TASKS."),
    (18.50, 18.75, "SCHEDULED TASKS."),
    (24.00, 24.25, "1-CLICK SITES."),
]


class _TrackableArray(np.ndarray):
    """Weakref-able ndarray subclass to verify exact GC eviction."""


def _make_trackable_clip(seed: int, n_frames: int = 4) -> _TrackableArray:
    rng = np.random.default_rng(seed)
    base = rng.integers(0, 256, size=(n_frames, 752, 1280, 3), dtype=np.uint8)
    return base.view(_TrackableArray)


def test_get_clip_frac_strictly_monotonic_all_2160_frames():
    seen_order = []
    last_cid = None
    for fi in range(build_v12.TOTAL_FRAMES):
        cid = build_v12.get_frame_clip_id(fi, WIPES)
        t = fi / build_v12.FPS
        if t >= 31.75:
            assert cid is None
        if cid is not None and cid != last_cid:
            assert cid not in seen_order, f"Clip {cid!r} revisited at frame {fi} (t={t:.3f}s)"
            seen_order.append(cid)
            last_cid = cid
    assert tuple(seen_order) == build_v12.CLIP_ORDER


def test_get_clip_specs_caps_fps_and_preserves_special_rates(monkeypatch, tmp_path):
    monkeypatch.setattr(build_v12, "CAP_V7", tmp_path)
    monkeypatch.setattr(build_v12, "CAP_V8", tmp_path)
    monkeypatch.setattr(build_v12, "CAP_V10", tmp_path)
    specs = build_v12.get_clip_specs()
    assert tuple(specs.keys()) == build_v12.CLIP_ORDER
    for cid in ("s1", "s2", "s3", "s4_tog", "s5_prev"):
        assert specs[cid].max_fps == build_v12.FPS == 60
        assert specs[cid].path.parent == tmp_path
    assert specs["s4_trig"].max_fps == 15
    assert specs["s5_build"].max_fps == 12


def test_get_clip_prefetch_env_parsing(monkeypatch):
    monkeypatch.delenv("CLIP_PREFETCH", raising=False)
    assert build_v12.get_clip_prefetch() is False

    for truthy in ("1", "true", "TRUE", "yes", "on"):
        monkeypatch.setenv("CLIP_PREFETCH", truthy)
        assert build_v12.get_clip_prefetch() is True

    for falsy in ("0", "false", "FALSE", "no", "off", ""):
        monkeypatch.setenv("CLIP_PREFETCH", falsy)
        assert build_v12.get_clip_prefetch() is False

    monkeypatch.setenv("CLIP_PREFETCH", "maybe")
    with pytest.raises(ValueError):
        build_v12.get_clip_prefetch()


def test_lazy_clip_manager_evicts_prior_clip_on_every_transition(tmp_path):
    specs = {
        cid: build_v12.ClipSpec(cid, tmp_path / f"{cid}.mp4", max_fps=60)
        for cid in build_v12.CLIP_ORDER
    }
    weak_refs: dict[str, weakref.ref] = {}
    load_events: list[tuple[str, int]] = []

    def _loader(path: Path, max_fps=None):
        cid = path.stem
        # Every previously loaded clip MUST already be GC'd before next clip decodes
        alive = [k for k, ref in weak_refs.items() if ref() is not None]
        assert alive == [], f"Expected 0 live clips before loading {cid}, found {alive}"
        arr = _make_trackable_clip(seed=len(load_events) + 1)
        weak_refs[cid] = weakref.ref(arr)
        load_events.append((cid, max_fps))
        return arr

    with build_v12.LazyClipManager(specs, prefetch=False, loader=_loader) as mgr:
        assert mgr.resident_clip_ids == ()
        for cid in build_v12.CLIP_ORDER:
            arr = mgr[cid]
            assert mgr.active_clip_id == cid
            assert mgr.resident_clip_ids == (cid,)
            # Re-reading same active clip must not re-decode
            assert mgr[cid] is arr
            del arr

        # Non-monotonic revisit must raise
        with pytest.raises(ValueError, match="Non-monotonic"):
            _ = mgr["s1"]

        # Releasing s5_prev leaves 0 clips allocated
        mgr.release_active()
        assert mgr.resident_clip_ids == ()
        assert weak_refs["s5_prev"]() is None

    assert [cid for cid, _ in load_events] == list(build_v12.CLIP_ORDER)
    assert all(ref() is None for ref in weak_refs.values())


def test_lazy_clip_manager_prefetch_max_two_resident_and_background_overlap(tmp_path):
    specs = {
        cid: build_v12.ClipSpec(cid, tmp_path / f"{cid}.mp4", max_fps=60)
        for cid in build_v12.CLIP_ORDER
    }
    s2_started = threading.Event()
    s2_release = threading.Event()
    loader_threads: dict[str, int] = {}
    main_tid = threading.get_ident()

    def _loader(path: Path, max_fps=None):
        cid = path.stem
        loader_threads[cid] = threading.get_ident()
        if cid == "s2":
            s2_started.set()
            s2_release.wait(timeout=5.0)
        return _make_trackable_clip(seed=hash(cid) % 10000)

    with build_v12.LazyClipManager(specs, prefetch=True, loader=_loader) as mgr:
        _ = mgr["s1"]
        # s2 should begin prefetching on a background worker while s1 is active
        assert s2_started.wait(timeout=5.0), "Background prefetch of s2 did not start"
        assert loader_threads["s2"] != main_tid
        assert mgr.resident_clip_ids == ("s1", "s2")
        s2_release.set()

        for cid in build_v12.CLIP_ORDER[1:]:
            _ = mgr[cid]
            assert len(mgr.resident_clip_ids) <= 2
            assert mgr.active_clip_id == cid

        mgr.release_active()
        assert mgr.resident_clip_ids == ()


def test_prefetch_terminates_ffmpeg_subprocess_cleanly_on_close(monkeypatch, tmp_path):
    """Closing LazyClipManager terminates any in-flight prefetch FFmpeg subprocess with no orphans."""
    pid_file = tmp_path / "prefetch_ffmpeg.pid"
    fake_ffmpeg = tmp_path / "fake_ffmpeg.py"
    frame_sz = 1280 * 752 * 3
    fake_ffmpeg.write_text(
        textwrap.dedent(
            f"""\
            #!{sys.executable}
            import os, sys, time
            args = " ".join(sys.argv[1:])
            if "s1_agent.mp4" in args:
                sys.stdout.buffer.write(b"\\x00" * {frame_sz})
                sys.stdout.buffer.flush()
                sys.exit(0)
            # Slow clip for s2 prefetch: record PID then block until terminated
            with open({str(pid_file)!r}, "w") as f:
                f.write(str(os.getpid()))
            sys.stdout.buffer.write(b"\\x01" * {frame_sz})
            sys.stdout.buffer.flush()
            time.sleep(60)
            """
        )
    )
    fake_ffmpeg.chmod(fake_ffmpeg.stat().st_mode | stat.S_IXUSR)

    monkeypatch.setattr(build_v12, "FFMPEG", str(fake_ffmpeg))
    monkeypatch.setattr(build_v12, "CAP_V7", tmp_path)
    monkeypatch.setattr(build_v12, "CAP_V8", tmp_path)
    monkeypatch.setattr(build_v12, "CAP_V10", tmp_path)

    specs = build_v12.get_clip_specs()
    mgr = build_v12.LazyClipManager(specs, prefetch=True)
    try:
        arr = mgr["s1"]
        assert arr.shape == (1, 752, 1280, 3)
        del arr
        # Wait until background prefetch spawns the slow mock FFmpeg for s2
        deadline = time.monotonic() + 5.0
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        assert pid_file.exists(), "Background prefetch subprocess did not start"
        child_pid = int(pid_file.read_text().strip())
    finally:
        t0 = time.monotonic()
        mgr.close()
        close_elapsed = time.monotonic() - t0

    assert close_elapsed < 3.0, f"close() took too long ({close_elapsed:.2f}s)"
    # Verify the subprocess is completely gone (no orphan)
    with pytest.raises(ProcessLookupError):
        os.kill(child_pid, 0)


def test_detect_visual_foley_lazy_skips_s4_trig_caps_fps_and_releases_each_clip(monkeypatch, tmp_path):
    monkeypatch.setattr(build_v12, "CAP_V7", tmp_path)
    monkeypatch.setattr(build_v12, "CAP_V8", tmp_path)
    monkeypatch.setattr(build_v12, "CAP_V10", tmp_path)
    specs = build_v12.get_clip_specs()

    weak_refs: dict[str, weakref.ref] = {}
    calls: list[tuple[str, int | None]] = []

    def _fake_load(path: Path, max_fps=None, **kwargs):
        alive = [k for k, ref in weak_refs.items() if ref() is not None]
        assert alive == [], f"Previous clip(s) still alive before loading {path.name}: {alive}"
        arr = _make_trackable_clip(seed=len(calls) + 10)
        weak_refs[path.name] = weakref.ref(arr)
        calls.append((path.name, max_fps))
        return arr

    monkeypatch.setattr(build_v12, "load_clip_frames", _fake_load)
    build_v12.detect_visual_foley(specs)

    expected_calls = [
        ("s1_agent.mp4", 30),
        ("s2_diffs_v8.mp4", 30),
        ("s3_parallel.mp4", 30),
        ("s4_sched_toggle.mp4", 30),
        ("s5_site_full_build.mp4", 12),
        ("s5_site_preview_live.mp4", 30),
    ]
    assert calls == expected_calls
    assert all(name != "s4_sched_trigger.mp4" for name, _ in calls)
    assert all(ref() is None for ref in weak_refs.values())


def test_load_clip_frames_caps_high_fps_without_upsampling_low_fps(tmp_path):
    p30 = tmp_path / "c30.mp4"
    p120 = tmp_path / "c120.mp4"
    subprocess.run(
        [build_v12.FFMPEG, "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=30:d=1", str(p30)],
        check=True,
    )
    subprocess.run(
        [build_v12.FFMPEG, "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64:r=120:d=1", str(p120)],
        check=True,
    )

    arr30_cap60 = build_v12.load_clip_frames(p30, target_w=64, target_h=64, max_fps=60)
    assert arr30_cap60.shape == (30, 64, 64, 3)

    arr120_cap60 = build_v12.load_clip_frames(p120, target_w=64, target_h=64, max_fps=60)
    assert arr120_cap60.shape == (60, 64, 64, 3)

    arr120_cap30 = build_v12.load_clip_frames(p120, target_w=64, target_h=64, max_fps=30)
    assert arr120_cap30.shape == (30, 64, 64, 3)


def _encode_synthetic_clip(path: Path, n_frames: int, fps: int, events: list[tuple[int, tuple[int, int, int, int], int]]):
    """Encode a 1280x752 MP4 with persistent UI state transitions inside foley boxes."""
    cmd = [
        build_v12.FFMPEG, "-y", "-v", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "1280x752", "-r", str(fps), "-i", "-",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p",
        str(path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    state = np.full((752, 1280, 3), 24, dtype=np.uint8)
    event_map = {}
    for fi, box, val in events:
        event_map.setdefault(fi, []).append((box, val))
    for fi in range(n_frames):
        if fi in event_map:
            for (y0, y1, x0, x1), val in event_map[fi]:
                state[y0:y1, x0:x1, :] = val
        proc.stdin.write(state.tobytes())
    proc.stdin.close()
    rc = proc.wait()
    assert rc == 0


def test_detect_visual_foley_matches_baseline_within_one_frame_at_30hz(monkeypatch, tmp_path):
    """Lazy 30fps-capped foley detection matches baseline 60fps all-clips foley within 1 frame (33.4ms)."""
    monkeypatch.setattr(build_v12, "CAP_V7", tmp_path)
    monkeypatch.setattr(build_v12, "CAP_V8", tmp_path)
    monkeypatch.setattr(build_v12, "CAP_V10", tmp_path)
    specs = build_v12.get_clip_specs()

    # 6-second 60 fps synthetic clips (360 frames each, ~1x real-time) with persistent UI transitions
    _encode_synthetic_clip(specs["s1"].path, 360, 60, [
        (30, (400, 490, 320, 960), 120),
        (54, (400, 490, 320, 960), 220),
    ])
    _encode_synthetic_clip(specs["s2"].path, 360, 60, [
        (45, (120, 650, 760, 1260), 220),
    ])
    _encode_synthetic_clip(specs["s3"].path, 360, 60, [
        (36, (400, 490, 320, 960), 120),
        (108, (100, 500, 260, 1100), 220),
        (180, (400, 490, 320, 960), 240),
    ])
    _encode_synthetic_clip(specs["s4_tog"].path, 360, 60, [
        (90, (245, 295, 1170, 1235), 220),
        (240, (245, 295, 1170, 1235), 40),
    ])
    # s4_trig deliberately NOT created — foley must skip it!
    _encode_synthetic_clip(specs["s5_build"].path, 360, 60, [
        (9, (400, 490, 320, 960), 220),
    ])
    _encode_synthetic_clip(specs["s5_prev"].path, 360, 60, [
        (90, (500, 700, 820, 1240), 120),
        (225, (500, 700, 820, 1240), 220),
    ])

    # Baseline: full 60 fps decode (matching original build_v12.py before refactor)
    baseline_clips = {
        "s1": build_v12.load_clip_frames(specs["s1"].path),
        "s2": build_v12.load_clip_frames(specs["s2"].path),
        "s3": build_v12.load_clip_frames(specs["s3"].path),
        "s4_tog": build_v12.load_clip_frames(specs["s4_tog"].path),
        "s5_build": build_v12.load_clip_frames(specs["s5_build"].path, max_fps=12),
        "s5_prev": build_v12.load_clip_frames(specs["s5_prev"].path),
    }
    base_ks, base_et, base_ui, base_tog = build_v12.detect_visual_foley(baseline_clips)
    del baseline_clips
    gc.collect()

    lazy_ks, lazy_et, lazy_ui, lazy_tog = build_v12.detect_visual_foley(specs)

    tol = 1.0 / 30.0 + 1e-6
    assert len(base_ks) > 0 and len(lazy_ks) == len(base_ks)
    for a, b in zip(base_ks, lazy_ks):
        assert abs(a - b) <= tol

    assert len(base_et) > 0 and len(lazy_et) == len(base_et)
    for a, b in zip(base_et, lazy_et):
        assert abs(a - b) <= tol

    assert [n for n, _ in lazy_ui] == [n for n, _ in base_ui]
    assert len(lazy_ui) >= 3
    for (_, a), (_, b) in zip(base_ui, lazy_ui):
        assert abs(a - b) <= tol

    assert [n for n, _ in lazy_tog] == [n for n, _ in base_tog]
    assert len(lazy_tog) == 2
    for (_, a), (_, b) in zip(base_tog, lazy_tog):
        assert abs(a - b) <= tol


def test_render_frames_to_process_lazy_matches_dict_and_releases_at_31_75(tmp_path):
    """LazyClipManager (sync and prefetch) matches dict-backed rendering byte-for-byte across all clip transitions."""
    clip_arrays = {
        cid: np.asarray(_make_trackable_clip(seed=idx + 100))
        for idx, cid in enumerate(build_v12.CLIP_ORDER)
    }
    specs = {
        cid: build_v12.ClipSpec(cid, tmp_path / f"{cid}.mp4", max_fps=60)
        for cid in build_v12.CLIP_ORDER
    }

    # Include every clip, every wipe, every direct clip->clip boundary (1259->1260, 1649->1650), and t>=31.75 (1905+)
    sample_indices = sorted(set(
        list(range(0, build_v12.TOTAL_FRAMES, 90))
        + [389, 390, 404, 405]
        + [749, 750, 764, 765]
        + [1109, 1110, 1124, 1125]
        + [1258, 1259, 1260, 1261]
        + [1439, 1440, 1454, 1455]
        + [1648, 1649, 1650, 1651]
        + [1903, 1904, 1905, 1906, 2159]
    ))

    hash_script = textwrap.dedent(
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

    def _run(clips_obj):
        proc = subprocess.Popen(
            [sys.executable, "-c", hash_script],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        build_v12.render_frames_to_process(
            proc,
            clips_obj,
            WIPES,
            workers=4,
            frame_indices=sample_indices,
        )
        out = proc.stdout.read().decode("utf-8").strip()
        proc.stdout.close()
        digest, total_str = out.split()
        assert int(total_str) == len(sample_indices) * FRAME_BYTES
        return digest

    dict_digest = _run(clip_arrays)

    for prefetch in (False, True):
        with build_v12.LazyClipManager(
            specs,
            prefetch=prefetch,
            loader=lambda p, max_fps=None: clip_arrays[p.stem],
        ) as mgr:
            lazy_digest = _run(mgr)
            assert lazy_digest == dict_digest
            # After rendering past t >= 31.75, s5_prev must already be released
            assert mgr.resident_clip_ids == ()
