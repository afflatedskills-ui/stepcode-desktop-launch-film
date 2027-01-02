import io
from pathlib import Path
from unittest import mock

import numpy as np
from PIL import Image
import pytest

import build_v12 as v12


def test_default_stamps_map_to_valid_frames():
    mapping = v12.map_stamps_to_frames(v12.CONTACT_STAMPS, fps=v12.FPS, total_frames=v12.TOTAL_FRAMES)

    expected_frames = [
        int(round(ts * v12.FPS)) for ts in v12.CONTACT_STAMPS
    ]
    assert len(v12.CONTACT_STAMPS) == 12
    assert sorted(mapping.keys()) == sorted(expected_frames)
    for fi, slots in mapping.items():
        assert 0 <= fi < v12.TOTAL_FRAMES
        assert len(slots) == 1

    # 6.66s must map to frame 400 (6.666667s), inside the LIVE DIFFS. wipe [6.50, 6.75)
    assert mapping[400] == [2]
    t_wipe = 400 / v12.FPS
    assert 6.50 <= t_wipe < 6.75


def test_map_stamps_clamps_and_handles_duplicates():
    stamps = [-1.5, 0.0, 1.0, 1.001, 36.0, 42.5]
    mapping = v12.map_stamps_to_frames(stamps, fps=v12.FPS, total_frames=v12.TOTAL_FRAMES)

    assert mapping[0] == [0, 1]
    assert mapping[60] == [2, 3]
    assert mapping[v12.TOTAL_FRAMES - 1] == [4, 5]


def test_capture_contact_thumbnail_dimensions_mode_and_memory_budget():
    canvas = Image.new("RGB", (v12.W, v12.H), (12, 34, 56))
    thumb = v12.capture_contact_thumbnail(canvas)

    assert thumb.size == (640, 360)
    assert thumb.mode == "RGB"

    # Mutating source canvas must not mutate the captured thumbnail
    canvas.paste((200, 210, 220), (0, 0, v12.W, v12.H))
    assert thumb.getpixel((0, 0)) == (12, 34, 56)

    # 12 RGB 640x360 thumbnails = 8,294,400 bytes (~7.91 MiB)
    raw_bytes_12 = len(thumb.tobytes()) * 12
    assert raw_bytes_12 == 8_294_400


def test_build_contact_sheet_layout_without_ffmpeg_or_temp_files(tmp_path: Path):
    colors = [
        (i * 20, (i * 40) % 256, (i * 60) % 256)
        for i in range(12)
    ]
    thumbs = [Image.new("RGB", (640, 360), col) for col in colors]
    out_png = tmp_path / "contact.png"

    with mock.patch.object(v12.subprocess, "run", side_effect=AssertionError("subprocess.run must not be called")), \
         mock.patch.object(v12.subprocess, "Popen", side_effect=AssertionError("subprocess.Popen must not be called")):
        sheet = v12.build_contact_sheet(thumbs, output_path=out_png)

    assert sheet.size == (2560, 1080)
    assert sheet.mode == "RGB"
    assert out_png.exists()

    # Only the final contact sheet file should exist in tmp_path (no _v12_th_*.png temp files)
    assert list(tmp_path.iterdir()) == [out_png]

    with Image.open(out_png) as saved:
        assert saved.size == (2560, 1080)
        assert saved.mode == "RGB"
        for i, col in enumerate(colors):
            cx = (i % 4) * 640 + 320
            cy = (i // 4) * 360 + 180
            assert saved.getpixel((cx, cy)) == col


def _make_synthetic_clips():
    """Create tiny synthetic RGB clip arrays with distinct colors per clip."""
    clip_colors = {
        "s1": (20, 80, 180),
        "s2": (40, 160, 90),
        "s3": (180, 70, 50),
        "s4_tog": (140, 60, 190),
        "s4_trig": (210, 140, 30),
        "s5_build": (30, 150, 180),
        "s5_prev": (90, 110, 200),
    }
    clips = {}
    for name, rgb in clip_colors.items():
        arr = np.empty((2, 752, 1280, 3), dtype=np.uint8)
        arr[:] = rgb
        clips[name] = arr
    return clips


class _DummyPopen:
    def __init__(self, out_mp4: Path, returncode: int = 0):
        self._out_mp4 = out_mp4
        self._returncode = returncode
        self.stdin = _CountingSink()
        self.stderr = io.BytesIO(b"mock ffmpeg error" if returncode != 0 else b"")

    def wait(self):
        if self._returncode == 0:
            self._out_mp4.write_bytes(b"mock-mp4")
        return self._returncode


class _CountingSink:
    def __init__(self):
        self.frames = 0
        self.closed = False

    def write(self, data: bytes):
        self.frames += 1
        return len(data)

    def flush(self):
        pass

    def close(self):
        self.closed = True


def test_main_generates_contact_sheet_in_memory_without_post_drive_ffmpeg(tmp_path: Path, monkeypatch):
    out_mp4 = tmp_path / "master.mp4"
    drive_mp4 = tmp_path / "drive.mp4"
    contact_png = tmp_path / "contact.png"

    monkeypatch.setattr(v12, "WORK_DIR", tmp_path)
    monkeypatch.setattr(v12, "OUT_MP4", out_mp4)
    monkeypatch.setattr(v12, "DRIVE_MP4", drive_mp4)
    monkeypatch.setattr(v12, "CONTACT_PNG", contact_png)

    clips = _make_synthetic_clips()
    monkeypatch.setattr(v12, "load_clip_frames", lambda path, **kw: clips[
        {
            "s1_agent.mp4": "s1",
            "s2_diffs_v8.mp4": "s2",
            "s3_parallel.mp4": "s3",
            "s4_sched_toggle.mp4": "s4_tog",
            "s4_sched_trigger.mp4": "s4_trig",
            "s5_site_full_build.mp4": "s5_build",
            "s5_site_preview_live.mp4": "s5_prev",
        }[Path(path).name]
    ])
    monkeypatch.setattr(v12, "detect_visual_foley", lambda c: ([], [], [], []))
    monkeypatch.setattr(v12, "build_audio", lambda *args: None)

    # Speed up per-frame background/window compositing in the 2,160-frame orchestration test
    # while keeping real wipe, offer, outro, thumbnail capture, and contact sheet assembly.
    base_bg_img = Image.new("RGB", (v12.W, v12.H), v12.CONTACT_BG)
    monkeypatch.setattr(v12, "render_porcelain_bg", lambda t, **kw: base_bg_img.copy())
    monkeypatch.setattr(v12, "render_porcelain_base", lambda t: np.full((v12.H, v12.W, 3), 246.0, dtype=np.float32))
    monkeypatch.setattr(v12, "_add_porcelain_sweep", lambda img, t, sweep_boost, **kw: img)
    monkeypatch.setattr(v12, "SHADOW_IMG", Image.new("RGBA", (1, 1), (0, 0, 0, 0)))
    win_cache = {
        tuple(int(c) for c in arr[0, 0, 0]): Image.new("RGB", (v12.WIN_W, v12.WIN_H), tuple(int(c) for c in arr[0, 0, 0]))
        for arr in clips.values()
    }
    monkeypatch.setattr(
        v12,
        "render_macro_window",
        lambda frame_src, zoom, fx, fy, **kw: win_cache[
            frame_src.getpixel((0, 0)) if isinstance(frame_src, Image.Image) else tuple(int(c) for c in frame_src[0, 0])
        ],
    )

    popen_calls = []
    run_calls = []

    def fake_popen(cmd, **kwargs):
        popen_calls.append(cmd)
        drive_mp4.write_bytes(b"mock-drive-mp4")
        return _DummyPopen(out_mp4, returncode=0)

    def fake_run(cmd, **kwargs):
        run_calls.append(cmd)
        return mock.Mock(returncode=0)

    monkeypatch.setattr(v12.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(v12.subprocess, "run", fake_run)

    v12.main()

    # Single FFmpeg Popen produces both OUT_MP4 and DRIVE_MP4; zero subprocess.run calls needed
    assert len(popen_calls) == 1
    assert str(out_mp4) in popen_calls[0]
    assert str(drive_mp4) in popen_calls[0]
    assert len(run_calls) == 0

    # Zero temporary thumbnail files created
    assert list(tmp_path.glob("_v12_th_*.png")) == []

    # Contact sheet exists with exact 2560x1080 RGB dimensions
    assert contact_png.exists()
    with Image.open(contact_png) as sheet:
        assert sheet.size == (2560, 1080)
        assert sheet.mode == "RGB"
        # Slot 0 (t=0.55s -> s1) center pixel matches s1 synthetic color
        assert sheet.getpixel((320, 180)) == (20, 80, 180)
        # Slot 2 (t=6.66s -> frame 400 -> LIVE DIFFS. opaque wipe) top-left corner is solid porcelain (248, 250, 252)
        assert sheet.getpixel((2 * 640 + 10, 10)) == (248, 250, 252)


def test_main_does_not_write_contact_sheet_when_encode_fails(tmp_path: Path, monkeypatch):
    out_mp4 = tmp_path / "master.mp4"
    drive_mp4 = tmp_path / "drive.mp4"
    contact_png = tmp_path / "contact.png"

    monkeypatch.setattr(v12, "WORK_DIR", tmp_path)
    monkeypatch.setattr(v12, "OUT_MP4", out_mp4)
    monkeypatch.setattr(v12, "DRIVE_MP4", drive_mp4)
    monkeypatch.setattr(v12, "CONTACT_PNG", contact_png)
    monkeypatch.setattr(v12, "TOTAL_FRAMES", 5)

    clips = _make_synthetic_clips()
    monkeypatch.setattr(v12, "load_clip_frames", lambda path, **kw: clips[
        {
            "s1_agent.mp4": "s1",
            "s2_diffs_v8.mp4": "s2",
            "s3_parallel.mp4": "s3",
            "s4_sched_toggle.mp4": "s4_tog",
            "s4_sched_trigger.mp4": "s4_trig",
            "s5_site_full_build.mp4": "s5_build",
            "s5_site_preview_live.mp4": "s5_prev",
        }[Path(path).name]
    ])
    monkeypatch.setattr(v12, "detect_visual_foley", lambda c: ([], [], [], []))
    monkeypatch.setattr(v12, "build_audio", lambda *args: None)
    monkeypatch.setattr(v12, "render_porcelain_bg", lambda t, **kw: Image.new("RGB", (v12.W, v12.H), v12.CONTACT_BG))
    monkeypatch.setattr(v12, "SHADOW_IMG", Image.new("RGBA", (1, 1), (0, 0, 0, 0)))
    monkeypatch.setattr(
        v12,
        "render_macro_window",
        lambda frame_src, zoom, fx, fy, **kw: Image.new(
            "RGB",
            (v12.WIN_W, v12.WIN_H),
            frame_src.getpixel((0, 0)) if isinstance(frame_src, Image.Image) else tuple(int(c) for c in frame_src[0, 0]),
        ),
    )
    monkeypatch.setattr(v12.subprocess, "Popen", lambda cmd, **kw: _DummyPopen(out_mp4, returncode=1))
    monkeypatch.setattr(v12.subprocess, "run", mock.Mock(side_effect=AssertionError("DRIVE_MP4 must not run")))

    with pytest.raises(RuntimeError, match="FFmpeg failed"):
        v12.main()

    assert not contact_png.exists()
    assert list(tmp_path.glob("_v12_th_*.png")) == []
