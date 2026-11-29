# Renders seamless code-rain loops as sprite sheets for the Matrix mod.
import random, sys
from PIL import Image, ImageDraw, ImageFont, ImageFilter

FONT, OUT = sys.argv[1], sys.argv[2]
SCALE = 2
TW, TH = 160, 150          # tile, logical px
CELL = 16                  # logical px
N = 30                     # frames in the loop (100 ms each: 3 s)
GRID = (6, 5)              # frames across, down
COLS = TW // CELL
ROWS = -(-TH // CELL)
GLYPHS = [chr(c) for c in range(0x30A2, 0x30F3)] + list("0123456789:.=*+-<>Z")
font = ImageFont.truetype(FONT, int(13 * SCALE))

# Each amount has a fixed number of streaks in a tile's 10 columns, so few,
# some and full always differ by the same amount, whatever the seed draws.
# A long gap after a streak keeps it off screen for part of the loop: with
# few, each tile shows its one streak about half the time.
AMOUNTS = (
    # name, streaks a tile, cycles (frames), trail (cells), gap after a 30-frame streak (cells), seed
    ("few", 1, [30], (6, 9), (9, 11), 11),
    ("some", 3, [30, 30, 15], (5, 9), (2, 6), 23),
    ("full", 10, [30, 30, 15, 15, 10], (5, 10), (0, 4), 37),
)
VERSION = 2  # in the file names, so Herdr loads new pictures, not cached ones

def build(count, cycles, trails, gaps, seed):
    rnd = random.Random(seed)
    lit = set(rnd.sample(range(COLS), count))
    cols = []
    for c in range(COLS):
        glyphs = [rnd.choice(GLYPHS) for _ in range(ROWS)]
        flick = {r: (rnd.choice(GLYPHS), rnd.choice([2, 3, 5, 6])) for r in range(ROWS) if rnd.random() < 0.1}
        streaks = []
        if c in lit:
            cycle = rnd.choice(cycles)
            trail = rnd.randint(*trails) * CELL
            gap = rnd.randint(*gaps) * CELL if cycle == 30 else rnd.randint(0, 2) * CELL
            streaks.append((cycle, rnd.randrange(cycle), trail, gap))
        cols.append((glyphs, flick, streaks))
    return cols

def glyph_at(col, r, f):
    glyphs, flick, _ = col
    if r in flick:
        alt, k = flick[r]
        if (f // k) % 2:
            return alt
    return glyphs[r]

def frame(cols, f):
    img = Image.new("RGB", (TW * SCALE, TH * SCALE), (0, 0, 0))
    glow = Image.new("RGB", img.size, (0, 0, 0))
    d = ImageDraw.Draw(img)
    g = ImageDraw.Draw(glow)
    for c, col in enumerate(cols):
        x = c * CELL * SCALE + 2 * SCALE
        for (cycle, phase, trail, gap) in col[2]:
            travel = TH + trail + CELL + gap
            head = ((f + phase) % cycle) / cycle * travel  # logical px, smooth
            for r in range(ROWS):
                y = r * CELL
                dist = head - y
                if 0 < dist <= trail:
                    a = 1 - dist / trail
                    a = a ** 1.4
                    near = dist < CELL * 1.5
                    colour = (int(150 * a), 255, int(170 * a)) if near else (0, int(255 * a), int(65 * a))
                    d.text((x, y * SCALE), glyph_at(col, r, f), font=font, fill=colour)
            hy = head - CELL
            if -CELL < hy < TH:
                r = max(0, min(ROWS - 1, int((hy + CELL / 2) // CELL)))
                d.rectangle([x - 2 * SCALE, hy * SCALE, x + (CELL - 2) * SCALE, (hy + CELL) * SCALE], fill=(0, 0, 0))
                d.text((x, hy * SCALE), glyph_at(col, r, f), font=font, fill=(235, 255, 240))
                g.text((x, hy * SCALE), glyph_at(col, r, f), font=font, fill=(120, 255, 160))
    glow = glow.filter(ImageFilter.GaussianBlur(3 * SCALE))
    from PIL import ImageChops
    return ImageChops.add(img, glow)

for name, count, cycles, trails, gaps, seed in AMOUNTS:
    cols = build(count, cycles, trails, gaps, seed)
    sheet = Image.new("RGB", (TW * SCALE * GRID[0], TH * SCALE * GRID[1]), (0, 0, 0))
    for f in range(N):
        sheet.paste(frame(cols, f), ((f % GRID[0]) * TW * SCALE, (f // GRID[0]) * TH * SCALE))
    sheet.save(f"{OUT}/rain-{name}-{VERSION}.jpg", quality=82)
    print(name, sheet.size)
