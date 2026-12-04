"""Compose twin frames into the 2 x 3 comparison GIF and a still.

Rows: flat slicer, Thari. Columns: the load cases in the order of the spec.
usage: python tools/compose_compare.py <frames_dir> <spec.json> <out.gif> <out_still.png>
Needs Pillow and ffmpeg.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw, ImageFont

FR, SPEC, GIF, STILL = sys.argv[1:5]
spec = json.load(open(SPEC))
metrics = json.load(open(os.path.join(FR, "metrics.json")))
keys = spec["examples"]
n = spec.get("frames", 40)
TITLES = {"bar-axial": "Pull along the bar, 600 N", "bar-side": "Side load, 40 N", "bar-twist": "Twist, 8 N·m"}
ROWS = [("flat", "Flat slicer", "flat layers, ±45° lines"), ("thari", "Thari", "stress-aligned")]

FONT = "/usr/share/fonts/opentype/inter/Inter-{}.otf"
f_title = ImageFont.truetype(FONT.format("SemiBold"), 19)
f_col = ImageFont.truetype(FONT.format("Medium"), 15)
f_tag = ImageFont.truetype(FONT.format("SemiBold"), 13)
f_small = ImageFont.truetype(FONT.format("Regular"), 12)
f_big = ImageFont.truetype(FONT.format("SemiBold"), 15)
INK, INK2, INK3 = (232, 234, 237), (165, 171, 180), (120, 127, 137)
BG, PANEL_TOP, PANEL_BOT, ACC = (20, 21, 24), (38, 41, 47), (24, 25, 29), (47, 124, 246)


def build(scale):
    pw, ph, gap, head, foot, side = 400 * scale, 280 * scale, 8 * scale, 78 * scale, 58 * scale, 12 * scale
    W = side * 2 + 3 * pw + 2 * gap
    H = head + 2 * ph + gap + foot
    panel_bg = Image.new("RGB", (pw, ph))
    d = ImageDraw.Draw(panel_bg)
    for y in range(ph):
        t = y / (ph - 1)
        d.line([(0, y), (pw, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(PANEL_TOP, PANEL_BOT)))
    base = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(base)
    s = scale
    ft = lambda f: f.font_variant(size=f.size * s)
    d.text((side, 14 * s), "Same bar, three loads: flat slicer against Thari, on the 5-axis twin", font=ft(f_title), fill=INK)
    for c, k in enumerate(keys):
        x = side + c * (pw + gap)
        d.text((x + 2 * s, 50 * s), TITLES.get(k, k), font=ft(f_col), fill=INK2)
    # legend
    ly = head + 2 * ph + gap + 16 * s
    stops = [(0, (47, 124, 246)), (0.22, (79, 176, 255)), (0.5, (242, 179, 61)), (1, (255, 77, 77))]
    lw = 150 * s
    for i in range(lw):
        t = i / (lw - 1)
        for j in range(1, len(stops)):
            if t <= stops[j][0]:
                (t0, a), (t1, b) = stops[j - 1], stops[j]
                u = (t - t0) / (t1 - t0)
                col = tuple(round(p + (q - p) * u) for p, q in zip(a, b))
                break
        d.line([(side + i, ly), (side + i, ly + 8 * s)], fill=col)
    d.text((side, ly + 12 * s), "0°", font=ft(f_small), fill=INK3)
    d.text((side + lw // 2 - 8 * s, ly + 12 * s), "45°", font=ft(f_small), fill=INK3)
    d.text((side + lw - 20 * s, ly + 12 * s), "90°", font=ft(f_small), fill=INK3)
    gx = side + lw + 18 * s
    d.text((gx, ly - 3 * s), "Bead colour: angle between the bead and the load, in the loaded zone", font=ft(f_small), fill=INK2)
    d.rectangle([gx, ly + 22 * s, gx + 14 * s, ly + 25 * s], fill=(107, 115, 128))
    d.text((gx + 20 * s, ly + 16 * s), "outside the loaded zone. Angles are medians over the loaded zone; perimeters left out on both.", font=ft(f_small), fill=INK3)
    return base, panel_bg, (pw, ph, gap, head, side)


def frame(base, panel_bg, geo, i, scale):
    pw, ph, gap, head, side = geo
    s = scale
    im = base.copy()
    d = ImageDraw.Draw(im)
    for r, (mode, name, sub) in enumerate(ROWS):
        for c, k in enumerate(keys):
            x, y = side + c * (pw + gap), head + r * (ph + gap)
            im.paste(panel_bg, (x, y))
            fr = Image.open(os.path.join(FR, f"{k}_{mode}_{i:03d}.png")).convert("RGBA").resize((pw, ph), Image.LANCZOS)
            im.paste(fr, (x, y), fr)
            tw = d.textlength(name, font=f_tag.font_variant(size=13 * s))
            d.rounded_rectangle([x + 8 * s, y + 8 * s, x + 18 * s + tw, y + 29 * s], radius=6 * s, fill=ACC if mode == "thari" else (70, 75, 84))
            d.text((x + 13 * s, y + 11 * s), name, font=f_tag.font_variant(size=13 * s), fill=(255, 255, 255))
            d.text((x + 24 * s + tw, y + 12 * s), sub, font=f_small.font_variant(size=12 * s), fill=INK3)
            m = metrics[k][mode]
            txt = f"bead to load {m['beadAngleMedian']:.0f}°"
            d.text((x + 10 * s, y + ph - 26 * s), txt, font=f_big.font_variant(size=15 * s), fill=INK)
            lt = f"layer to load {m['angleMedian']:.0f}°"
            d.text((x + 14 * s + d.textlength(txt, font=f_big.font_variant(size=15 * s)), y + ph - 24 * s), lt, font=f_small.font_variant(size=12 * s), fill=INK3)
    return im


base, panel_bg, geo = build(1)
tmp = tempfile.mkdtemp()
hold = 22
for i in range(n):
    frame(base, panel_bg, geo, i, 1).save(os.path.join(tmp, f"f{i:03d}.png"))
for j in range(hold):
    shutil.copy(os.path.join(tmp, f"f{n - 1:03d}.png"), os.path.join(tmp, f"f{n + j:03d}.png"))
subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", "9", "-i", os.path.join(tmp, "f%03d.png"),
                "-vf", "split[a][b];[a]palettegen=max_colors=192:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle",
                "-loop", "0", GIF], check=True)
shutil.rmtree(tmp)
b2, p2, g2 = build(2)
st = frame(b2, p2, g2, n - 1, 2)
st.convert("RGB").save(STILL, optimize=True)
print(GIF, round(os.path.getsize(GIF) / 1e6, 2), "MB;", STILL, round(os.path.getsize(STILL) / 1e6, 2), "MB")
