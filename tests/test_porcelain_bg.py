import math
import numpy as np
from PIL import Image
import pytest

import build_v12 as v12


def _reference_render_porcelain_bg(t: float, sweep_boost: float = 0.0) -> Image.Image:
    """Original 2D meshgrid reference implementation for equivalence testing."""
    yy, xx = np.mgrid[0:v12.H, 0:v12.W].astype(np.float32)
    cx1 = v12.W * (0.50 + 0.18 * math.sin(t * 0.55))
    cy1 = v12.H * (0.44 + 0.14 * math.cos(t * 0.45))
    g1 = np.exp(-(((xx - cx1) ** 2 + (yy - cy1) ** 2) / (740.0 ** 2)))
    cx2 = v12.W * (0.50 - 0.20 * math.cos(t * 0.40))
    cy2 = v12.H * (0.60 + 0.12 * math.sin(t * 0.52))
    g2 = np.exp(-(((xx - cx2) ** 2 + (yy - cy2) ** 2) / (660.0 ** 2)))
    img = v12.BASE_BG_NP.copy()
    img[:, :, 0] += g1 * 6.0 - g2 * 4.0
    img[:, :, 1] += g1 * 8.0 + g2 * 2.0
    img[:, :, 2] += g1 * 13.0 + g2 * 11.0
    if sweep_boost > 0.0:
        sx = (t * 640.0) % (v12.W + 600) - 300
        band = np.exp(-(((xx - sx - (yy - v12.H * 0.5) * 0.35) ** 2) / (220.0 ** 2)))
        img[:, :, 0] += band * 10.0 * sweep_boost
        img[:, :, 1] += band * 13.0 * sweep_boost
        img[:, :, 2] += band * 19.0 * sweep_boost
    return Image.fromarray(np.clip(img, 0, 255).astype(np.uint8), mode="RGB")


def _max_abs_diff(im1: Image.Image, im2: Image.Image) -> int:
    a = np.asarray(im1, dtype=np.int16)
    b = np.asarray(im2, dtype=np.int16)
    return int(np.max(np.abs(a - b)))


def _synthetic_window() -> Image.Image:
    rng = np.random.default_rng(42)
    arr = rng.integers(0, 256, size=(v12.WIN_H, v12.WIN_W, 3), dtype=np.uint8)
    return Image.fromarray(arr, mode="RGB")


def test_1d_coordinate_vectors_replace_2d_grids():
    assert not hasattr(v12, "XX")
    assert not hasattr(v12, "YY")
    assert v12.XS.shape == (v12.W,)
    assert v12.YS.shape == (v12.H,)
    assert v12.XS.dtype == np.float32
    assert v12.YS.dtype == np.float32


def test_skipped_interior_is_strictly_opaque_in_win_mask():
    mask_np = np.asarray(v12.WIN_MASK)
    inner = mask_np[
        v12.WIN_RADIUS : v12.WIN_H - v12.WIN_RADIUS,
        v12.WIN_RADIUS : v12.WIN_W - v12.WIN_RADIUS,
    ]
    assert np.all(inner == 255)


@pytest.mark.parametrize("t", [0.0, 4.2, 13.1, 25.0, 31.233])
def test_occluded_window_frames_match_reference(t: float):
    win_img = _synthetic_window()

    ref_canvas = _reference_render_porcelain_bg(t, sweep_boost=0.0)
    ref_canvas.paste(v12.SHADOW_IMG, (v12.WIN_X - v12.SHADOW_PAD, v12.WIN_Y - v12.SHADOW_PAD), v12.SHADOW_IMG)
    ref_canvas.paste(win_img, (v12.WIN_X, v12.WIN_Y), v12.WIN_MASK)

    opt_canvas = v12.render_porcelain_bg(t, sweep_boost=0.0, border_only=True)
    opt_canvas.paste(v12.SHADOW_IMG, (v12.WIN_X - v12.SHADOW_PAD, v12.WIN_Y - v12.SHADOW_PAD), v12.SHADOW_IMG)
    opt_canvas.paste(win_img, (v12.WIN_X, v12.WIN_Y), v12.WIN_MASK)

    assert _max_abs_diff(ref_canvas, opt_canvas) <= 1


@pytest.mark.parametrize("t", [31.25, 31.50, 31.733])
def test_fade_transition_shared_base_matches_reference(t: float):
    win_img = _synthetic_window()
    p_sil = v12.ease_in_out_cubic((t - 31.25) / 0.50)

    ref_canvas = _reference_render_porcelain_bg(t, sweep_boost=0.0)
    ref_fade = _reference_render_porcelain_bg(t, sweep_boost=1.0)
    ref_canvas.paste(v12.SHADOW_IMG, (v12.WIN_X - v12.SHADOW_PAD, v12.WIN_Y - v12.SHADOW_PAD), v12.SHADOW_IMG)
    ref_canvas.paste(win_img, (v12.WIN_X, v12.WIN_Y), v12.WIN_MASK)
    ref_blended = Image.blend(ref_canvas, ref_fade, p_sil ** 1.45)

    base_bg = v12.render_porcelain_base(t)
    opt_canvas = v12._bg_array_to_image(base_bg)
    v12._add_porcelain_sweep(base_bg, t, sweep_boost=1.0)
    opt_fade = v12._bg_array_to_image(base_bg)
    opt_canvas.paste(v12.SHADOW_IMG, (v12.WIN_X - v12.SHADOW_PAD, v12.WIN_Y - v12.SHADOW_PAD), v12.SHADOW_IMG)
    opt_canvas.paste(win_img, (v12.WIN_X, v12.WIN_Y), v12.WIN_MASK)
    opt_blended = Image.blend(opt_canvas, opt_fade, p_sil ** 1.45)

    assert _max_abs_diff(ref_fade, opt_fade) <= 1
    assert _max_abs_diff(ref_blended, opt_blended) <= 1


@pytest.mark.parametrize(
    "t,sweep_boost",
    [
        (0.55, 0.0),
        (31.75, 1.0),
        (32.80, 1.0),
        (33.875, 0.8),
        (35.50, 0.8),
    ],
)
def test_full_frame_separable_matches_reference(t: float, sweep_boost: float):
    ref_img = _reference_render_porcelain_bg(t, sweep_boost=sweep_boost)
    opt_img = v12.render_porcelain_bg(t, sweep_boost=sweep_boost)
    assert opt_img.size == (v12.W, v12.H)
    assert opt_img.mode == "RGB"
    assert _max_abs_diff(ref_img, opt_img) <= 1


def test_border_only_buffer_does_not_alias_returned_images():
    im1 = v12.render_porcelain_bg(0.0, border_only=True)
    snap1 = np.asarray(im1).copy()
    im2 = v12.render_porcelain_bg(5.0, border_only=True)
    assert np.array_equal(np.asarray(im1), snap1)
    assert not np.array_equal(np.asarray(im1), np.asarray(im2))
