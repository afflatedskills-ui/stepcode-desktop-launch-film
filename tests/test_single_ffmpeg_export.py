import io
import json
import shutil
import struct
import subprocess
import wave
from pathlib import Path

import numpy as np
from PIL import Image
import pytest

import build_v12 as v12


def _parse_top_level_mp4_atoms(path: Path) -> list[str]:
    """Return ordered top-level MP4 box types (e.g. ['ftyp', 'moov', 'mdat'])."""
    atoms = []
    data = path.read_bytes()
    pos = 0
    n = len(data)
    while pos + 8 <= n:
        size, box_type = struct.unpack(">I4s", data[pos : pos + 8])
        if size == 1:
            size = struct.unpack(">Q", data[pos + 8 : pos + 16])[0]
        elif size == 0:
            size = n - pos
        atoms.append(box_type.decode("latin1"))
        pos += size
    return atoms


def _write_test_wav(path: Path, duration_s: float = 1.0, sr: int = 48000) -> None:
    n = int(round(duration_s * sr))
    t = np.arange(n, dtype=np.float64) / sr
    tone = (0.2 * np.sin(2.0 * np.pi * 440.0 * t) * 32767.0).astype(np.int16)
    stereo = np.stack([tone, tone], axis=1)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(stereo.tobytes())


def test_build_export_ffmpeg_cmd_single_process_two_outputs(tmp_path: Path):
    master_wav = tmp_path / "master.wav"
    out_mp4 = tmp_path / "master.mp4"
    drive_mp4 = tmp_path / "drive.mp4"

    cmd = v12.build_export_ffmpeg_cmd(master_wav, out_mp4, drive_mp4)

    expected = [
        v12.FFMPEG, "-y",
        "-f", "rawvideo", "-vcodec", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{v12.W}x{v12.H}", "-r", str(v12.FPS), "-i", "-",
        "-i", str(master_wav),
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
        "-movflags", "+faststart", "-shortest",
        str(out_mp4),
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
        "-movflags", "+faststart", "-shortest",
        str(drive_mp4),
    ]
    assert cmd == expected
    assert cmd.count("-i") == 2
    assert cmd.count("-map") == 4


def test_main_spawns_single_export_ffmpeg_and_no_drive_reencode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
):
    out_mp4 = tmp_path / "StepCode_Desktop_Launch_Film_v12.mp4"
    drive_mp4 = tmp_path / "StepCode_Desktop_Launch_Film_v12_drive.mp4"
    master_wav = tmp_path / "master_v12_48k_norm.wav"
    contact_png = tmp_path / "StepCode_Launch_Film_v12_ContactSheet.png"

    monkeypatch.setattr(v12, "WORK_DIR", tmp_path)
    monkeypatch.setattr(v12, "OUT_MP4", out_mp4)
    monkeypatch.setattr(v12, "DRIVE_MP4", drive_mp4)
    monkeypatch.setattr(v12, "MASTER_WAV", master_wav)
    monkeypatch.setattr(v12, "CONTACT_PNG", contact_png)
    monkeypatch.setattr(v12, "TOTAL_FRAMES", 3)

    dummy_clip = np.zeros((2, 752, 1280, 3), dtype=np.uint8)
    monkeypatch.setattr(v12, "load_clip_frames", lambda *args, **kwargs: dummy_clip)
    monkeypatch.setattr(v12, "detect_visual_foley", lambda clips: ([], [], [], []))
    monkeypatch.setattr(v12, "build_audio", lambda *args, **kwargs: master_wav.write_bytes(b"RIFF"))

    popen_calls = []
    run_calls = []

    class FakeStdin:
        def __init__(self):
            self.bytes_written = 0
            self.closed = False

        def write(self, data: bytes) -> int:
            self.bytes_written += len(data)
            return len(data)

        def close(self) -> None:
            self.closed = True

    class FakeProc:
        def __init__(self):
            self.stdin = FakeStdin()
            self.stderr = io.BytesIO(b"")

        def wait(self) -> int:
            out_mp4.write_bytes(b"0" * (2 * 1024 * 1024))
            drive_mp4.write_bytes(b"1" * (1 * 1024 * 1024))
            return 0

    fake_proc = FakeProc()

    def fake_popen(cmd, **kwargs):
        popen_calls.append(cmd)
        return fake_proc

    def fake_run(cmd, **kwargs):
        run_calls.append(cmd)
        # Simulate contact sheet thumbnail extraction
        thumb_path = Path(cmd[-1])
        Image.new("RGB", (640, 360), (246, 247, 250)).save(thumb_path)
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(v12.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(v12.subprocess, "run", fake_run)

    v12.main()

    assert len(popen_calls) == 1
    assert popen_calls[0] == v12.build_export_ffmpeg_cmd(master_wav, out_mp4, drive_mp4)
    assert fake_proc.stdin.closed is True
    assert fake_proc.stdin.bytes_written == 3 * v12.W * v12.H * 3

    # Ensure no subprocess.run call transcodes OUT_MP4 into DRIVE_MP4
    for cmd in run_calls:
        assert str(drive_mp4) not in cmd
    # Only the 12 contact sheet thumbnail extractions run via subprocess.run
    assert len(run_calls) == 12
    assert contact_png.exists()

    stdout = capsys.readouterr().out
    assert f"[DONE] Master v12: {out_mp4}" in stdout
    assert f"[DONE] Drive copy: {drive_mp4}" in stdout


@pytest.mark.parametrize("failing_output", ["master", "drive"])
def test_main_raises_runtime_error_with_stderr_when_either_output_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failing_output: str
):
    master_wav = tmp_path / "master_v12_48k_norm.wav"
    _write_test_wav(master_wav, duration_s=0.1, sr=v12.SR)

    missing_dir = tmp_path / "does_not_exist"
    out_mp4 = (missing_dir / "master.mp4") if failing_output == "master" else (tmp_path / "master.mp4")
    drive_mp4 = (missing_dir / "drive.mp4") if failing_output == "drive" else (tmp_path / "drive.mp4")

    monkeypatch.setattr(v12, "WORK_DIR", tmp_path)
    monkeypatch.setattr(v12, "OUT_MP4", out_mp4)
    monkeypatch.setattr(v12, "DRIVE_MP4", drive_mp4)
    monkeypatch.setattr(v12, "MASTER_WAV", master_wav)
    monkeypatch.setattr(v12, "TOTAL_FRAMES", 5)

    dummy_clip = np.zeros((2, 752, 1280, 3), dtype=np.uint8)
    monkeypatch.setattr(v12, "load_clip_frames", lambda *args, **kwargs: dummy_clip)
    monkeypatch.setattr(v12, "detect_visual_foley", lambda clips: ([], [], [], []))
    monkeypatch.setattr(v12, "build_audio", lambda *args, **kwargs: None)

    with pytest.raises(RuntimeError, match="FFmpeg failed") as exc_info:
        v12.main()

    msg = str(exc_info.value)
    assert "does_not_exist" in msg or "No such file or directory" in msg


def test_real_single_ffmpeg_multi_output_streams_and_faststart(tmp_path: Path):
    ffprobe = shutil.which("ffprobe")
    assert ffprobe is not None, "ffprobe is required for stream inspection"

    master_wav = tmp_path / "master.wav"
    out_mp4 = tmp_path / "master.mp4"
    drive_mp4 = tmp_path / "drive.mp4"
    _write_test_wav(master_wav, duration_s=1.0, sr=v12.SR)

    cmd = v12.build_export_ffmpeg_cmd(master_wav, out_mp4, drive_mp4)
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    frame = np.full((v12.H, v12.W, 3), 246, dtype=np.uint8).tobytes()
    for _ in range(v12.FPS):
        proc.stdin.write(frame)
    proc.stdin.close()
    err = proc.stderr.read().decode("utf-8", errors="ignore")
    rc = proc.wait()
    assert rc == 0, f"FFmpeg failed ({rc}): {err}"

    for mp4_path in (out_mp4, drive_mp4):
        assert mp4_path.exists() and mp4_path.stat().st_size > 0
        atoms = _parse_top_level_mp4_atoms(mp4_path)
        assert "moov" in atoms and "mdat" in atoms
        assert atoms.index("moov") < atoms.index("mdat"), f"Expected moov before mdat in {mp4_path}: {atoms}"

        probe = json.loads(
            subprocess.check_output(
                [ffprobe, "-v", "error", "-show_streams", "-show_format", "-of", "json", str(mp4_path)]
            ).decode("utf-8")
        )
        v_streams = [s for s in probe["streams"] if s["codec_type"] == "video"]
        a_streams = [s for s in probe["streams"] if s["codec_type"] == "audio"]
        assert len(v_streams) == 1
        assert len(a_streams) == 1

        vs = v_streams[0]
        assert vs["codec_name"] == "h264"
        assert vs["width"] == 1920
        assert vs["height"] == 1080
        assert vs["pix_fmt"] == "yuv420p"
        assert vs["avg_frame_rate"] == "60/1"

        aus = a_streams[0]
        assert aus["codec_name"] == "aac"
        assert int(aus["sample_rate"]) == 48000
        assert int(aus["channels"]) == 2
        assert abs(float(probe["format"]["duration"]) - 1.0) < 0.08
