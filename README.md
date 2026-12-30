# Step Code Desktop — 36s Editorial Launch Film & Reproducible Pipeline

> **Unofficial Community Showcase · Not affiliated with StepFun.**

A 36-second (`1080p60`, `120 BPM`) product launch film for **Step Code Desktop**, built from **100% live-recorded footage** of the unmodified desktop app and assembled entirely in Python (`Pillow` + `NumPy` + `FFmpeg`) with procedural beat-synced music, visual-diff tactile foley, and an automated 12-gate multimodal video judge loop.

[![Step Code Desktop Launch Film v12 Contact Sheet (Click to Watch on Google Drive)](media/StepCode_Launch_Film_v12_ContactSheet.png)](https://drive.google.com/file/d/1cSxffUlXffpNeYibvyJchsFQvGj4KaLz/view?usp=drivesdk)

- **Watch / Preview Final Video (Google Drive):** [StepCode_Desktop_Launch_Film_v12.mp4](https://drive.google.com/file/d/1cSxffUlXffpNeYibvyJchsFQvGj4KaLz/view?usp=drivesdk) (`36.00s`, `1920×1080`, `60 fps`, `H.264 + AAC`, `5.37 MB`)
- **Live 1-Click Site Built in the Video:** [`warm-meadow-68d6.page.stepcloud.ai`](https://warm-meadow-68d6.page.stepcloud.ai/)

## 1. The Visual & Editorial Style System

To avoid cluttered, over-hyped "AI promo" templates, this film follows a strict **Luminous Porcelain Editorial** design system:

| Element | Spec | Why It Works |
| :--- | :--- | :--- |
| **Studio Canvas** | `#F6F7FA` porcelain with subtle `48px` dot grid and slow dual-lobe radial light drift | Feels like an architectural desk rather than a harsh dark void or flat white screen |
| **Window Framing** | `1824×1026` (`95%` of `1920×1080`), `16px` corner radius, soft diffused drop shadow (`blur=18`, `alpha=34`), `2px` `#DAE0EC` hairline border | Eliminates dead margins while preserving a crisp floating desktop silhouette |
| **Zero "Four Eyes" Title Wipes** | `0.250s` (`15` frames = exact 1/8 note at `120 BPM`) **100% opaque `#F8FAFC`** full-frame wipes (`LIVE DIFFS.`, `PARALLEL TASKS.`, `SCHEDULED TASKS.`, `1-CLICK SITES.`) with upward spring settle and a center-out `#0066FF` accent rule spaced `+26px` below the glyph baseline | Viewers never have to split attention between explanatory text on top and live UI underneath; incoming clip playback starts on the exact frame after each wipe snaps away |
| **Sidebar-Aligned Macro Typing Zoom** | `1.245x` zoom locked to `fx=0.598` (`x0=252px`, the exact sidebar divider) during typing, pulling smoothly out to `1.00x` wide `0.25s` before `Enter` submission | Makes typed prompts effortlessly legible without slicing the right composer border (`Step 5 Max` + send arrow) or leaving stray 1–2 character sidebar slivers on the left |
| **Kinetic Speed-Ramp for Long Runs** | `16x` time-remapping across multi-second builds (e.g., `1-Click Sites` generating `index.html +705 -6`), cutting directly into real-time interaction on the published output | Shows real end-to-end proof without making viewers wait for generation |
| **500ms Silence Drop + Iris** | Exact `500ms` digital silence (`31.250s–31.750s`) synced to an expanding `#0066FF` porcelain ring before the `0M → 100M FREE TOKENS` odometer slam | Creates dramatic contrast before the closing offer card |
| **Pill-Free Brand Outro & WCAG AAA Disclosures** | Bare royal-blue `#0066FF` URL (`platform.stepfun.ai/step-code`) with zero pill box; `26px` `#0F172A` disclosures held `2.125s` (`≥ 2.0s`, `>14:1` contrast) | Clean, trustworthy typography without visual clutter or unreadable fine print |

## 2. Audio & Visual-Diff Foley Architecture

Instead of manually placing sound effects on a timeline, `build_v12.py` synthesizes the entire `48 kHz` stereo soundtrack procedurally and **detects UI events directly from the video frames**:

1. **120 BPM Editorial Groove (`0.000s–31.250s`):** Synthesized sub-kick, crisp 16th-note filtered noise hi-hats, harmonic plucks, and warm chord pad locked to `0.500s` beats.
2. **Pixel-Diff Visual Foley (`detect_visual_foley`):** Scans bounding boxes over the composer (`y=400..490`), diff panel, preview buttons, and the Scheduled Tasks toggle switch (`x=1170..1235, y=245..295`) at `30 Hz` to automatically trigger:
   - Mechanical keystroke clicks + deeper `Enter` thocks
   - Crisp double-transient mouse clicks (press + release)
   - Boosted two-tone mechanical detent snaps on the physical `ON/OFF` toggle switch
   - Sidechain bed ducking (`apply_duck`) around key clicks and toggles so foley cuts through cleanly
3. **Silence Drop & Odometer Resolution:** Hard-zeros samples from `31.250s` to `31.750s` (`6ms` de-click fade), then lands on a sub-bass slam, ascending odometer ticks (`31.77s–32.71s`), crystalline lock snap (`32.750s`), and major-seventh outro chord (`33.875s–36.000s`).
4. **Broadcast Loudness:** Normalized via FFmpeg `loudnorm=I=-14:TP=-1.0:LRA=9`.

## 3. How to Reproduce This Video

### Step 1: Record Clean Live Desktop Clips

Record `1280×752` (or `16:9` matching your target aspect ratio) lossless/high-bitrate MP4 screen captures of real app workflows and place them in `./captures/`:

| Filename | Workflow Captured |
| :--- | :--- |
| `s1_agent.mp4` | Cold open: typing a prompt into the composer, submitting, and live agent tool execution |
| `s2_diffs_v8.mp4` | Expanding and scrolling through a real live unified code diff (`+` green / `-` red) |
| `s3_parallel.mp4` | Starting a second concurrent task while the first runs in the sidebar |
| `s4_sched_toggle.mp4` | Flipping the physical `ON/OFF` toggle switch on a real scheduled task |
| `s4_sched_trigger.mp4` | `Run history` transitioning into an automatically triggered scheduled run |
| `s5_site_full_build.mp4` | Typing a `Site` prompt and recording the full end-to-end build (later speed-ramped `16x`) |
| `s5_site_preview_live.mp4` | Real-time clicks (`Windows` tab, `Copy`) and smooth scroll on the published site preview |

**Capture tips for cleanest results:**
- Enable **Do Not Disturb** on the OS so system notifications do not pop up mid-recording.
- Dismiss any upgrade/promo banners inside the app before recording.
- Avoid pausing longer than `0.4s` between clicks so the raw footage stays kinetic.

### Step 2: Install Dependencies & Render

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Render 1080p60 master MP4, web/Drive MP4, and 4x3 contact sheet
python build_v12.py
```

By default, `build_v12.py` reads clips from `./captures` (override with `CAPTURES_DIR=/path/to/clips`) and uses `ffmpeg` from `PATH` or `static-ffmpeg` (override with `FFMPEG_BIN=/path/to/ffmpeg`).

Outputs generated in the repo root:
- `StepCode_Desktop_Launch_Film_v12.mp4` (CRF 17 master)
- `StepCode_Desktop_Launch_Film_v12_drive.mp4` (CRF 23 `+faststart` web/social copy)
- `StepCode_Launch_Film_v12_ContactSheet.png` (12-frame visual QA contact sheet)

### Step 3: Run the Closed-Loop 12-Gate Video Judge (Optional)

Every iteration (`v4` → `v12`) was audited against a 12-gate rubric (`judge_prompt_v12.txt`) using Google AI Studio (`gemini-4-neon`, Thinking Level `Extra High`, `Agentic` video understanding) via Chrome DevTools Protocol (`aistudio_judge.mjs`):

```bash
# Requires Chrome Canary / Chromium running with --remote-debugging-port=9222 signed into Google AI Studio
node aistudio_judge.mjs StepCode_Desktop_Launch_Film_v12_drive.mp4 judge_prompt_v12.txt judge_v12_result.json
```

## 4. 12-Gate Launch Film Benchmark (`v12` Scorecard)

Audited on `StepCode_Desktop_Launch_Film_v12.mp4` (`10/12 PASS`):

| Gate | Requirement | `v12` Result |
| :--- | :--- | :--- |
| `G01` Time-to-First-Value | `≤ 2.5s`, live UI in frame 0 | **PASS** (`0.00s` UI, `1.30s` live agent run) |
| `G02` Live Animated UI Share | `≥ 55%` of runtime | **PASS** (`84.03%` live UI) |
| `G03` Pure Text / Offer Share | `≤ 15%` of runtime | **PASS** (`14.58%` across 4 wipes + Offer + Outro) |
| `G04` Zero Frozen Stills / Recycled Clips | `0.0%` recycled, no static `> 0.5s` | **FAIL** (`0%` recycled; minor `0.7–0.9s` inter-click pauses in raw capture) |
| `G05` Kinetic Beat-Tag & Zero "Four Eyes" | `2–3` words, `0` subtitles, opaque pre-scene wipe | **PASS** (`0.250s` opaque wipes + `+26px` blue rule draw-in) |
| `G06` Macro-to-Wide Framing | `~95%` fill, zero edge clipping | **FAIL** (composers & sidebar clean; minor top cube apex crop at `00:00` + OS toast edge during zoom-out) |
| `G07` Harness vs. Model Focus | Desktop harness only (no `1M CONTEXT.`) | **PASS** |
| `G08` Authentic Desktop UI Fidelity | Unmodified real app footage end-to-end | **PASS** |
| `G09` AV Beat Sync & Silence Drop | `120 BPM` grid + `500ms` silence (`31.25s–31.75s`) | **PASS** |
| `G10` Tactile Foley Presence | Keystrokes, clicks, physical toggle, odometer | **PASS** |
| `G11` Pill-Free Brand Outro | Bare blue URL, zero pill/border | **PASS** |
| `G12` Truthful Disclosures Legibility | `≥ 22px`, WCAG AAA contrast, held `≥ 2.0s` | **PASS** (`26px`, `2.125s` hold) |

## Repository Layout

```text
.
├── README.md
├── build_v12.py                                 # Full 1080p60 compositing + procedural audio/foley pipeline
├── aistudio_judge.mjs                           # Automated CDP multimodal video judge harness
├── judge_prompt_v12.txt                         # 12-gate launch film benchmark prompt
├── requirements.txt                             # Python dependencies
└── media/
    └── StepCode_Launch_Film_v12_ContactSheet.png  # 12-frame visual QA contact sheet preview
```
