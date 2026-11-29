#!/usr/bin/env python3
"""Builds Agent Smith's reel for the Matrix mod from his source clips.

    build-smith-reel.py CLIPS_DIR MOD_DIR

CLIPS_DIR holds the source clips (agent-<name>.mp4, 640 x 640, 24 frames a
second, five seconds each). MOD_DIR is mods/matrix. The script writes one
sprite sheet a clip to MOD_DIR/sheets/smith3-<name>.jpg and the reel's data
to MOD_DIR/kit/smith-reel.js.

It needs ffmpeg on the PATH and Python with numpy, scipy and Pillow.

What it does, in order:
1. Lines every clip up with one framing. The idle clip was made from a wider
   still, so it is scaled up about 1.46 times; the others already match.
2. Matches each clip's colour to the reference by its first frame.
3. Cuts each clip down to the frames its beat uses (see BEATS) and packs them
   into a sheet at 24 frames a second.
4. Measures how far each frame is from Smith at rest, and finds the frames
   inside each clip that the player can jump between without a visible cut
   (the "video textures" method: compare a short window around each frame,
   so position and movement both match).
"""
import json, os, subprocess, sys
import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage, signal

SRC, MOD = sys.argv[1], sys.argv[2]
N = 640            # source frame size
CELL = 160         # sheet cell, px (the tile is 116 to 140 logical px; more costs memory)
QUALITY = 84
VERSION = 4        # in the file names, so Herdr loads new pictures, not cached ones
CROP = (71.3, 3.1, 496.0)  # x, y, side of the head-and-shoulders crop, in reference px
REFERENCE = "nod"  # its first frame is the rest pose every clip starts from
A = 48             # analysis size
JUMP_FLOOR = 2.4   # a cut this close (RMS, 0 to 255) disappears under a two-frame blend

# Each beat: which source frames to keep (lo..hi), where the gesture starts
# (entry), the part he can stay in while the reason lasts (hold), and how he
# gets back to rest: "forward" plays on to `out`; "reverse" plays back to
# `entry`. Talking clips ("talk") stay in their hold and leave from any frame
# close to rest. Frames are source frames; the data file uses sheet indices.
BEATS = {
    "standby": dict(lo=0, hi=120, kind="home"),
    "agent":   dict(lo=28, hi=120, entry=30, out=118, exit="forward"),             # tilts his head
    "look":    dict(lo=0, hi=36, entry=2, hold=(28, 36), exit="reverse"),          # glances aside
    "lean":    dict(lo=2, hi=120, entry=4, hold=(44, 92), out=120, exit="forward"),  # leans in to the glass
    "tap":     dict(lo=12, hi=88, entry=14, hold=(24, 72), out=86, exit="forward"),  # drums his fingers
    "chin":    dict(lo=10, hi=120, entry=12, hold=(40, 94), out=120, exit="forward"),
    "explain": dict(lo=0, hi=92, entry=2, hold=(6, 92), kind="talk"),
    "writing": dict(lo=0, hi=120, entry=2, hold=(6, 116), kind="talk"),
    "glare":   dict(lo=2, hi=66, entry=4, hold=(48, 66), exit="reverse"),          # lowers his glasses
    "nod":     dict(lo=4, hi=60, entry=6, out=58, exit="forward"),
    "running": dict(lo=10, hi=92, entry=12, hold=(52, 92), exit="reverse"),        # hand to his earpiece
    "warning": dict(lo=4, hi=72, entry=6, hold=(30, 72), exit="reverse"),
}
SOURCE = {"standby": "agent-standby", "agent": "agent", "look": "agent-look", "lean": "agent-lean",
          "tap": "agent-tap", "chin": "agent-chin", "explain": "agent-explain", "writing": "agent-writing",
          "glare": "agent-glare", "nod": "agent-nod", "running": "agent-running", "warning": "agent-warning"}


def decode(name):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", os.path.join(SRC, f"{SOURCE[name]}.mp4"),
                          "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], check=True, capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1, N, N, 3)


def grey(img, size):
    return np.asarray(Image.fromarray(img).convert("L").resize((size, size), Image.BILINEAR), dtype=np.float32)


def edges(a):
    return np.hypot(ndimage.sobel(a, 1), ndimage.sobel(a, 0))


def align(first, ref_first):
    """Scale and offset that put `first` over the reference, by normalised
    cross-correlation of edge maps over a range of scales."""
    R = 200
    ref = edges(grey(ref_first, R))
    t = ref[10:150, 40:160]
    t = (t - t.mean()) / t.std()
    ones = np.ones_like(t)
    best = None
    for s in np.arange(0.9, 1.9, 0.01):
        S = int(round(R * s))
        e = edges(grey(first, S))
        c = signal.fftconvolve(e, t[::-1, ::-1], mode="valid")
        m = signal.fftconvolve(e, ones, mode="valid") / t.size
        m2 = signal.fftconvolve(e * e, ones, mode="valid") / t.size
        ncc = c / (np.sqrt(np.maximum(m2 - m * m, 1e-6)) * t.size)
        iy, ix = np.unravel_index(np.argmax(ncc), ncc.shape)
        if best is None or ncc[iy, ix] > best[0]:
            best = (float(ncc[iy, ix]), float(s), (ix - 40) * N / R, (iy - 10) * N / R)
    return best


def crop_box(scale, dx, dy):
    x, y, side = CROP
    return ((x + dx) / scale, (y + dy) / scale, side / scale)


def cut(img, box, size):
    x, y, s = box
    return Image.fromarray(img).crop((round(x), round(y), round(x + s), round(y + s))).resize((size, size), Image.LANCZOS)


def colour_fix(first, ref_first):
    a = np.asarray(first, dtype=np.float32)
    b = np.asarray(ref_first, dtype=np.float32)
    gain = b.std(axis=(0, 1)) / np.maximum(a.std(axis=(0, 1)), 1e-3)
    off = b.mean(axis=(0, 1)) - gain * a.mean(axis=(0, 1))
    return gain, off


def apply_colour(img, gain, off):
    a = np.asarray(img, dtype=np.float32) * gain + off
    return Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))


def main():
    ref_frames = decode(REFERENCE)
    ref_first = ref_frames[0]
    ref_cut = cut(ref_first, crop_box(1, 0, 0), CELL)
    clips, small, report = {}, {}, {}
    for name, beat in BEATS.items():
        frames = ref_frames if SOURCE[name] == f"agent-{REFERENCE}" else decode(name)
        score, s, dx, dy = align(frames[0], ref_first)
        if abs(s - 1) < 0.03 and abs(dx) < 8 and abs(dy) < 8:
            s, dx, dy = 1.0, 0.0, 0.0  # already lined up
        box = crop_box(s, dx, dy)
        gain, off = colour_fix(cut(frames[0], box, CELL), ref_cut)
        lo, hi = beat["lo"], beat["hi"]
        kept = []
        for i in range(lo, hi + 1):
            im = apply_colour(cut(frames[i], box, CELL), gain, off)
            kept.append(im.filter(ImageFilter.UnsharpMask(radius=1.2, percent=40, threshold=2)))
        small[name] = np.stack([np.asarray(im.resize((A, A), Image.BILINEAR), dtype=np.float32) for im in kept])
        cols = int(np.ceil(np.sqrt(len(kept))))
        rows = int(np.ceil(len(kept) / cols))
        sheet = Image.new("RGB", (cols * CELL, rows * CELL))
        for k, im in enumerate(kept):
            sheet.paste(im, ((k % cols) * CELL, (k // cols) * CELL))
        file = f"smith{VERSION}-{name}.jpg"
        sheet.save(os.path.join(MOD, "sheets", file), quality=QUALITY, optimize=True, progressive=False)
        clips[name] = dict(file=file, n=len(kept), cols=cols, rows=rows)
        report[name] = dict(ncc=round(score, 3), scale=round(s, 3), frames=len(kept))
        print(name, report[name], flush=True)

    # Distance from rest for every kept frame (RMS, 0 to 255).
    rest = small["nod"][BEATS["nod"]["entry"] - BEATS["nod"]["lo"]]
    restd = {k: np.sqrt(((v - rest) ** 2).mean(axis=(1, 2, 3))) for k, v in small.items()}

    def window_cost(v, i, j):
        """How visible a cut is from frame i to frame j of one clip: compare
        the frames after the cut with what would have come next."""
        total, wsum = 0.0, 0.0
        for k, w in ((-1, 1), (0, 2), (1, 1)):
            a, b = i + 1 + k, j + k
            if 0 <= a < len(v) and 0 <= b < len(v):
                total += w * np.sqrt(((v[a] - v[b]) ** 2).mean())
                wsum += w
        return total / max(wsum, 1)

    # Seamless jumps inside each home or hold stretch, for endless variety.
    jumps = {}
    for name, beat in BEATS.items():
        v = small[name]
        lo = beat["lo"]
        if beat.get("kind") == "home":
            a, b = 0, len(v) - 1
        elif "hold" in beat:
            a, b = beat["hold"][0] - lo, min(beat["hold"][1] - lo, len(v) - 1)
        else:
            continue
        steps = [np.sqrt(((v[i] - v[i + 1]) ** 2).mean()) for i in range(a, b)]
        limit = max(float(np.percentile(steps, 60)) * 1.15, JUMP_FLOOR) if steps else 0
        found = {}
        for i in range(a, b + 1):
            for j in range(a, b + 1):
                if abs(j - (i + 1)) < 10:
                    continue
                c = window_cost(v, i, j)
                if c <= limit:
                    found.setdefault(i, []).append([j, round(float(c), 1)])
        # Keep the three best from each frame.
        jumps[name] = {str(i): sorted(lst, key=lambda x: x[1])[:3] for i, lst in found.items()}
        print(name, "jumps", sum(len(x) for x in jumps[name].values()), "limit", round(limit, 2))

    # Where he comes back into his idle clip from any frame of any clip.
    home = small["standby"]
    homes = {}
    for name, v in small.items():
        best = []
        for i in range(len(v)):
            d = np.sqrt(((home - v[i]) ** 2).mean(axis=(1, 2, 3)))
            g = int(np.argmin(d))
            best.append([g, round(float(d[g]), 1)])
        homes[name] = best

    beats = {}
    for name, beat in BEATS.items():
        lo = beat["lo"]
        out = {k: (v - lo if isinstance(v, int) else [v[0] - lo, v[1] - lo] if isinstance(v, tuple) else v)
               for k, v in beat.items() if k not in ("lo", "hi")}
        beats[name] = out

    data = dict(fps=24, cell=CELL, clips=clips, beats=beats,
                rest={k: [round(float(x), 1) for x in v] for k, v in restd.items()},
                jumps=jumps, home=homes)
    with open(os.path.join(MOD, "kit", "smith-reel.js"), "w") as f:
        f.write("// Agent Smith's reel, made by tools/build-smith-reel.py in the share package. Don't edit by hand.\n")
        f.write("// fps: frames a second. clips: each sheet. beats: frame indices in each sheet.\n")
        f.write("// rest: each frame's distance from Smith at rest (0 to 255). jumps: seamless\n")
        f.write("// cuts inside a home or hold stretch, [to, cost]. home: the closest idle frame, [frame, cost].\n")
        f.write("export const REEL = ")
        f.write(json.dumps(data, separators=(",", ":")))
        f.write(";\n")
    print(json.dumps(report))


if __name__ == "__main__":
    main()
