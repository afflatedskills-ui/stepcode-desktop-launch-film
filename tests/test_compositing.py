import numpy as np
from PIL import Image, ImageDraw
import pytest

import build_v12 as v12


WIPES = [
    (6.50, 6.75, "LIVE DIFFS."),
    (12.50, 12.75, "PARALLEL TASKS."),
    (18.50, 18.75, "SCHEDULED TASKS."),
    (24.00, 24.25, "1-CLICK SITES."),
]


def _make_synthetic_clips():
    rng = np.random.default_rng(123)
    return {
        name: rng.integers(0, 256, size=(4, 752, 1280, 3), dtype=np.uint8)
        for name in ("s1", "s2", "s3", "s4_tog", "s4_trig", "s5_build", "s5_prev")
    }


@pytest.fixture(scope="module")
def synthetic_clips():
    return _make_synthetic_clips()


def _reference_composite_window(canvas: Image.Image, win_img: Image.Image) -> None:
    canvas.paste(v12.SHADOW_IMG, (v12.WIN_X - v12.SHADOW_PAD, v12.WIN_Y - v12.SHADOW_PAD), v12.SHADOW_IMG)
    canvas.paste(win_img, (v12.WIN_X, v12.WIN_Y), v12.WIN_MASK)


def _reference_render_frame_bytes(fi: int, clips: dict) -> bytes:
    """Reference implementation using full SHADOW_IMG/WIN_MASK pastes and 1920x1080 RGBA overlays."""
    t = fi / v12.FPS
    if t < 31.75:
        if t >= 31.25:
            base_bg = v12.render_porcelain_base(t)
            canvas = v12._bg_array_to_image(base_bg)
        else:
            canvas = v12.render_porcelain_bg(t, sweep_boost=0.0, border_only=True)
        cid, frac = v12.get_clip_frac(min(t, 31.249))
        src = v12.sample_clip(clips[cid], frac)

        if t < 6.50:
            lt = t
            if lt < 1.10:
                p = v12.ease_out_cubic(lt / 1.10)
                zoom = 1.245 + 0.015 * p
                fx, fy = 0.598, 0.50
            else:
                p = v12.ease_out_expo((lt - 1.10) / 1.90)
                drift = (lt - 1.10) / 5.40
                zoom = 1.260 - 0.240 * p - 0.020 * drift
                fx = 0.598 - 0.098 * p
                fy = 0.50
        elif t < 12.50:
            lt = max(0.0, t - 6.75)
            p = lt / 5.75
            zoom = 1.00 + 0.025 * p
            fx, fy = 0.50, 0.50
        elif t < 18.50:
            lt = max(0.0, t - 12.75)
            if lt < 0.85:
                zoom, fx, fy = 1.245, 0.598, 0.43
            else:
                p = v12.ease_out_expo((lt - 0.85) / 1.85)
                drift = (lt - 0.85) / 4.90
                zoom = 1.245 - 0.225 * p - 0.020 * drift
                fx = 0.598 - 0.098 * p
                fy = 0.43 + 0.07 * p
        elif t < 24.00:
            lt = max(0.0, t - 18.75)
            p = lt / 5.25
            zoom = 1.00 + 0.020 * np.sin(p * np.pi)
            fx, fy = 0.50, 0.50
        else:
            lt = max(0.0, t - 24.25)
            if lt < 1.35:
                p = v12.ease_out_cubic(lt / 1.35)
                zoom = 1.245 + 0.015 * p
                fx, fy = 0.598, 0.59
            elif lt < 3.25:
                p = v12.ease_out_expo((lt - 1.35) / 1.90)
                zoom = 1.260 - 0.260 * p
                fx = 0.598 - 0.098 * p
                fy = 0.59 - 0.09 * p
            else:
                p = min(1.0, (lt - 3.25) / 3.75)
                zoom = 1.00 + 0.025 * p
                fx, fy = 0.50, 0.50

        win_img = v12.render_macro_window(src, zoom, fx, fy)
        if t >= 31.25:
            p_sil = v12.ease_in_out_cubic((t - 31.25) / 0.50)
            v12._add_porcelain_sweep(base_bg, t, sweep_boost=1.0)
            fade_bg = v12._bg_array_to_image(base_bg)
            _reference_composite_window(canvas, win_img)
            canvas = Image.blend(canvas, fade_bg, p_sil ** 1.45)
            d = ImageDraw.Draw(canvas)
            rad = int(120 + p_sil * 420)
            d.ellipse(
                [v12.W // 2 - rad, v12.H // 2 - rad, v12.W // 2 + rad, v12.H // 2 + rad],
                outline=(0, 102, 255),
                width=max(1, int(4 * (1.0 - p_sil))),
            )
        else:
            _reference_composite_window(canvas, win_img)
            d = ImageDraw.Draw(canvas)
            d.rounded_rectangle(
                [v12.WIN_X, v12.WIN_Y, v12.WIN_X + v12.WIN_W - 1, v12.WIN_Y + v12.WIN_H - 1],
                radius=v12.WIN_RADIUS,
                outline=(218, 224, 236),
                width=2,
            )
    elif t < 33.875:
        lt = t - 31.75
        fonts = v12._get_thread_fonts()
        canvas = v12.render_porcelain_bg(t, sweep_boost=1.0)
        ov = Image.new("RGBA", (v12.W, v12.H), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)
        od.ellipse(
            [v12.W // 2 - 330, v12.H // 2 - 330, v12.W // 2 + 330, v12.H // 2 + 330],
            fill=(0, 102, 255, 16),
            outline=(0, 102, 255, 58),
            width=3,
        )
        canvas.paste(ov, (0, 0), ov)
        d = ImageDraw.Draw(canvas)
        v12.draw_centered(d, 355, "STEP CODE DESKTOP", fonts["offer_kick"], (0, 102, 255))
        val = min(99, int(100 * v12.ease_out_cubic(lt / 1.000))) if lt < 1.000 else 100
        v12.draw_centered(d, 415, f"{val}M FREE TOKENS", fonts["offer_big"], (15, 23, 42))
        bar_w = int(280 * v12.ease_out_cubic(min(1.0, lt / 0.50)))
        d.rounded_rectangle(
            [v12.W // 2 - bar_w // 2, 578, v12.W // 2 + bar_w // 2, 586],
            radius=4,
            fill=(0, 102, 255),
        )
        v12.draw_centered(
            d,
            954,
            "Desktop only · Claim & use by Dec 31, 2026 (23:59 UTC+8) · While supplies last",
            fonts["disc"],
            (15, 23, 42),
        )
    else:
        lt = t - 33.875
        fonts = v12._get_thread_fonts()
        canvas = v12.render_porcelain_bg(t, sweep_boost=0.8)
        ov = Image.new("RGBA", (v12.W, v12.H), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)
        od.ellipse(
            [v12.W // 2 - 220, 320 - 220, v12.W // 2 + 220, 320 + 220],
            fill=(0, 102, 255, 14),
        )
        canvas.paste(ov, (0, 0), ov)
        d = ImageDraw.Draw(canvas)
        v12.draw_step_emblem(d, v12.W // 2, 340, 1.35, lt * 3.0)
        v12.draw_centered(d, 468, "Step Code Desktop", fonts["outro_title"], (15, 23, 42))
        v12.draw_centered(d, 574, "platform.stepfun.ai/step-code", fonts["outro_url"], (0, 102, 255))
        v12.draw_centered(
            d,
            954,
            "Unofficial Community Showcase · Not affiliated with StepFun",
            fonts["disc"],
            (15, 23, 42),
        )
    return canvas.tobytes()


def test_win_mask_transparent_pixels_confined_to_corners():
    mask_np = np.asarray(v12.WIN_MASK)
    assert set(np.unique(mask_np).tolist()) == {0, 255}
    r = v12.WIN_RADIUS
    non_corner = mask_np.copy()
    non_corner[:r, :r] = 255
    non_corner[:r, -r:] = 255
    non_corner[-r:, :r] = 255
    non_corner[-r:, -r:] = 255
    assert np.all(non_corner == 255)


def test_shadow_strips_and_static_overlays_geometry():
    assert len(v12._SHADOW_STRIPS) == 4
    for strip, (x, y) in v12._SHADOW_STRIPS:
        assert 0 <= x and x + strip.width <= v12.W
        assert 0 <= y and y + strip.height <= v12.H

    assert len(v12._SHADOW_CORNERS) == 4
    for canvas_box, pos, shadow_patch, inv_mask in v12._SHADOW_CORNERS:
        assert shadow_patch.size == (v12.WIN_RADIUS, v12.WIN_RADIUS)
        assert inv_mask.size == (v12.WIN_RADIUS, v12.WIN_RADIUS)
        assert canvas_box[:2] == pos

    assert v12._OFFER_OVERLAY.size == (666, 666)
    assert v12._OFFER_OVERLAY_POS == (v12.W // 2 - 333, v12.H // 2 - 333)
    assert v12._OUTRO_OVERLAY.size == (444, 444)
    assert v12._OUTRO_OVERLAY_POS == (v12.W // 2 - 222, 320 - 222)


def test_composite_window_exact_byte_parity_random_pixels():
    rng = np.random.default_rng(7)
    bg_arr = rng.integers(0, 256, size=(v12.H, v12.W, 3), dtype=np.uint8)
    win_arr = rng.integers(0, 256, size=(v12.WIN_H, v12.WIN_W, 3), dtype=np.uint8)

    ref_canvas = Image.fromarray(bg_arr.copy(), mode="RGB")
    opt_canvas = Image.fromarray(bg_arr.copy(), mode="RGB")
    win_img = Image.fromarray(win_arr, mode="RGB")

    _reference_composite_window(ref_canvas, win_img)
    v12.composite_window(opt_canvas, win_img)

    assert opt_canvas.tobytes() == ref_canvas.tobytes()


@pytest.mark.parametrize(
    "fi",
    [
        # Live-UI bordered frames across scenes
        0,
        60,
        420,
        900,
        1500,
        1874,
        # Live-UI fade-out frames (31.25s <= t < 31.75s)
        1875,
        1890,
        1904,
        # Offer frames (31.75s <= t < 33.875s)
        1905,
        1950,
        2032,
        # Outro frames (t >= 33.875s)
        2033,
        2080,
        2159,
    ],
)
def test_render_frame_bytes_exact_parity_all_branches(fi: int, synthetic_clips):
    expected = _reference_render_frame_bytes(fi, synthetic_clips)
    actual = v12.render_frame_bytes(fi, synthetic_clips, WIPES)
    assert actual == expected


@pytest.mark.parametrize("fi", [1905, 1950, 2033, 2080])
def test_offer_and_outro_allocate_no_rgba_buffers(fi: int, synthetic_clips, monkeypatch):
    real_new = Image.new

    def _forbid_rgba_new(mode, size, color=0):
        if mode == "RGBA":
            raise AssertionError(f"Unexpected per-frame RGBA allocation: {size}")
        return real_new(mode, size, color)

    monkeypatch.setattr(v12.Image, "new", _forbid_rgba_new)
    out = v12.render_frame_bytes(fi, synthetic_clips, WIPES)
    assert len(out) == v12.W * v12.H * 3
