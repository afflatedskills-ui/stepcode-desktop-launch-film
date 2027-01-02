import threading
from concurrent.futures import ThreadPoolExecutor

import numpy as np
from PIL import Image, ImageDraw
import pytest

import build_v12 as v12


def _reference_render_macro_window(frame_np: np.ndarray, zoom: float, fx: float, fy: float) -> Image.Image:
    sh, sw, _ = frame_np.shape
    cw = sw / zoom
    ch = sh / zoom
    x0 = max(0.0, min(sw - cw, fx * sw - cw / 2.0))
    y0 = max(0.0, min(sh - ch, fy * sh - ch / 2.0))
    pil = Image.fromarray(frame_np, mode="RGB")
    return pil.crop((x0, y0, x0 + cw, y0 + ch)).resize((v12.WIN_W, v12.WIN_H), Image.Resampling.LANCZOS)


def _make_textured_frame(seed: int = 7) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return rng.integers(0, 256, size=(752, 1280, 3), dtype=np.uint8)


def test_sample_clip_index_clamping_and_equivalence():
    arr = np.arange(10 * 4 * 4 * 3, dtype=np.uint8).reshape((10, 4, 4, 3))
    assert v12.sample_clip_index(arr, -0.5) == 0
    assert v12.sample_clip_index(arr, 0.0) == 0
    assert v12.sample_clip_index(arr, 0.5) == 4
    assert v12.sample_clip_index(arr, 0.999) == 8
    assert v12.sample_clip_index(arr, 1.5) == 8

    for frac in (-0.2, 0.0, 0.123, 0.5, 0.855, 0.999, 1.2):
        idx = v12.sample_clip_index(arr, frac)
        assert np.array_equal(v12.sample_clip(arr, frac), arr[idx])


@pytest.mark.parametrize(
    "zoom,fx,fy",
    [
        (1.0, 0.50, 0.50),
        (1.025, 0.50, 0.50),
        (1.245, 0.598, 0.50),
        (1.245, 0.598, 0.43),
        (1.260, 0.598, 0.59),
    ],
)
def test_render_macro_window_matches_reference_interior_and_accepts_pil_or_np(zoom, fx, fy):
    frame_np = _make_textured_frame()
    frame_pil = Image.fromarray(frame_np, mode="RGB")

    ref = _reference_render_macro_window(frame_np, zoom, fx, fy)
    opt_from_np = v12.render_macro_window(frame_np, zoom, fx, fy)
    opt_from_pil = v12.render_macro_window(frame_pil, zoom, fx, fy)

    assert opt_from_np.size == (v12.WIN_W, v12.WIN_H)
    assert opt_from_np.mode == "RGB"
    assert np.array_equal(np.asarray(opt_from_np), np.asarray(opt_from_pil))

    ref_np = np.asarray(ref, dtype=np.int16)
    opt_np = np.asarray(opt_from_pil, dtype=np.int16)
    # Interior pixels match pil.crop().resize() exactly; only 1-3px Lanczos border tap differs slightly.
    interior_diff = np.abs(ref_np[10:-10, 10:-10] - opt_np[10:-10, 10:-10])
    assert int(interior_diff.max()) == 0


def test_zero_sidebar_sliver_bleeding_at_macro_typing_boundary():
    """Verify no dark sidebar sliver leaks past the 2px hairline border at zoom=1.245, fx=0.598."""
    frame_np = np.full((752, 1280, 3), 250, dtype=np.uint8)
    # Dark sidebar strictly to the left of the integer crop boundary x0=251
    frame_np[:, :251, :] = (20, 20, 20)

    win_img = v12.render_macro_window(frame_np, 1.245, 0.598, 0.50)

    canvas = Image.new("RGB", (v12.W, v12.H), (246, 247, 250))
    canvas.paste(win_img, (v12.WIN_X, v12.WIN_Y), v12.WIN_MASK)
    d = ImageDraw.Draw(canvas)
    d.rounded_rectangle(
        [v12.WIN_X, v12.WIN_Y, v12.WIN_X + v12.WIN_W - 1, v12.WIN_Y + v12.WIN_H - 1],
        radius=v12.WIN_RADIUS,
        outline=(218, 224, 236),
        width=2,
    )

    # Inspect pixels immediately inside the 2px left hairline border at vertical midpoint
    canvas_np = np.asarray(canvas)
    inner_left_strip = canvas_np[v12.H // 2, v12.WIN_X + 2 : v12.WIN_X + 20, :]
    assert int(inner_left_strip.min()) >= 240


def test_macro_window_cache_source_and_window_hits():
    clip_arr = np.stack([_make_textured_frame(1), _make_textured_frame(2)], axis=0)
    cache = v12.MacroWindowCache(max_entries=2)

    # First call: both source PIL and window miss
    im1 = cache.get_macro_window("s1", 0, clip_arr, 1.245, 0.598, 0.50)
    assert cache.source_misses == 1
    assert cache.source_hits == 0
    assert cache.window_misses == 1
    assert cache.window_hits == 0

    # Exact same (cid, frame_idx, crop_box): window cache hit (no extra source lookup or resize)
    im2 = cache.get_macro_window("s1", 0, clip_arr, 1.245, 0.598, 0.50)
    assert im2 is im1
    assert cache.window_hits == 1
    assert cache.window_misses == 1

    # Same (cid, frame_idx), different crop_box: window miss, source PIL cache hit
    im3 = cache.get_macro_window("s1", 0, clip_arr, 1.10, 0.55, 0.50)
    assert im3 is not im1
    assert cache.window_misses == 2
    assert cache.source_hits == 1
    assert cache.source_misses == 1

    # Different frame_idx: both miss
    cache.get_macro_window("s1", 1, clip_arr, 1.10, 0.55, 0.50)
    assert cache.source_misses == 2
    assert cache.window_misses == 3


def test_silence_fade_and_scene3_static_lock_hit_window_cache():
    rng = np.random.default_rng(123)
    clips = {
        name: rng.integers(0, 256, size=(12, 752, 1280, 3), dtype=np.uint8)
        for name in ("s1", "s2", "s3", "s4_tog", "s4_trig", "s5_build", "s5_prev")
    }
    wipes = [
        (6.50, 6.75, "LIVE DIFFS."),
        (12.50, 12.75, "PARALLEL TASKS."),
        (18.50, 18.75, "SCHEDULED TASKS."),
        (24.00, 24.25, "1-CLICK SITES."),
    ]

    # 30-frame silence fade tail (31.25s .. 31.75s -> frame indices 1875 .. 1904)
    fade_cache = v12.MacroWindowCache(max_entries=2)
    for fi in range(1875, 1905):
        v12.render_frame_bytes(fi, clips, wipes, frame_cache=fade_cache)
    assert fade_cache.window_misses == 1
    assert fade_cache.window_hits == 29
    assert fade_cache.source_misses == 1

    # Scene 3 static lock (12.75s .. 13.60s -> frame indices 765 .. 815, 51 frames)
    s3_cache = v12.MacroWindowCache(max_entries=2)
    for fi in range(765, 816):
        v12.render_frame_bytes(fi, clips, wipes, frame_cache=s3_cache)
    assert s3_cache.window_hits > 0
    assert s3_cache.window_misses < 51


def test_macro_window_cache_single_flight_thread_safety(monkeypatch):
    clip_arr = np.stack([_make_textured_frame(9)], axis=0)
    cache = v12.MacroWindowCache(max_entries=4)

    resize_calls = 0
    resize_lock = threading.Lock()
    orig_render = v12.render_macro_window

    def _counting_render(*args, **kwargs):
        nonlocal resize_calls
        with resize_lock:
            resize_calls += 1
        return orig_render(*args, **kwargs)

    monkeypatch.setattr(v12, "render_macro_window", _counting_render)

    barrier = threading.Barrier(4)

    def _worker():
        barrier.wait(timeout=5)
        return cache.get_macro_window("s5_prev", 0, clip_arr, 1.025, 0.50, 0.50)

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = [f.result() for f in [pool.submit(_worker) for _ in range(4)]]

    assert resize_calls == 1
    assert all(im is results[0] for im in results)
    assert cache.window_misses == 1
    assert cache.window_hits == 3


def test_single_flight_cache_propagates_exception_without_deadlock():
    cache = v12._BoundedSingleFlightCache(max_entries=2)
    started = threading.Event()
    release = threading.Event()

    def _boom():
        started.set()
        release.wait(timeout=5)
        raise RuntimeError("boom")

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(cache.get_or_compute, ("k", 1), _boom)
        assert started.wait(timeout=5)
        f2 = pool.submit(cache.get_or_compute, ("k", 1), _boom)
        release.set()

        with pytest.raises(RuntimeError, match="boom"):
            f1.result(timeout=5)
        with pytest.raises(RuntimeError, match="boom"):
            f2.result(timeout=5)

    # Subsequent call can succeed after failed key was cleaned up
    assert cache.get_or_compute(("k", 1), lambda: "ok") == "ok"
