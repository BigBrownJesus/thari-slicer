"""Compose the README comparison figures from tools/render_figs.cjs panels and tools/fea_printed.mjs results.

images/cone_compare.png: cone twist and side load; layer lines and failure index, flat against Thari.
images/bar_compare.png: bar pull, side load, twist; top-layer beads and failure index, flat against Thari.
usage: python tools/compose_figs.py <panels_dir> <fea_dir> <panels_dir>/metrics.json <images_dir>
"""
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFont

PAN, FEA, MET, OUT = sys.argv[1:5]
S = 2
metrics = json.load(open(MET))
FONT = "/usr/share/fonts/opentype/inter/Inter-{}.otf"
f = lambda w, z: ImageFont.truetype(FONT.format(w), z * S)
f_title, f_head, f_row, f_small, f_num = f("SemiBold", 22), f("Medium", 15), f("SemiBold", 16), f("Regular", 13), f("Regular", 14)
INK, INK2, INK3, BG, ACC = (236, 238, 241), (172, 178, 187), (126, 133, 143), (17, 18, 20), (74, 144, 255)
ANGLE = [(0, (74, 144, 255)), (0.22, (108, 192, 255)), (0.5, (242, 179, 61)), (1, (255, 77, 77))]
FEAR = [(0, (31, 63, 191)), (0.25, (31, 159, 224)), (0.5, (60, 196, 106)), (0.75, (242, 210, 48)), (1, (232, 56, 44))]


def ramp(d, x, y, w, h, stops):
    for i in range(w):
        t = i / max(w - 1, 1)
        for j in range(1, len(stops)):
            if t <= stops[j][0]:
                (t0, a), (t1, b) = stops[j - 1], stops[j]
                u = (t - t0) / (t1 - t0)
                d.line([(x + i, y), (x + i, y + h)], fill=tuple(round(p + (q - p) * u) for p, q in zip(a, b)))
                break


def panel_bg(w, h):
    im = Image.new("RGB", (w, h))
    d = ImageDraw.Draw(im)
    for y in range(h):
        t = y / (h - 1)
        d.line([(0, y), (w, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip((32, 34, 39), (20, 21, 24))))
    return im


def figure(path, title, cols, rows, pw, ph, legends, foot):
    m, g, lab, head, top = 16 * S, 8 * S, 240 * S, 34 * S, 56 * S
    W = m * 2 + lab + len(cols) * pw * S + (len(cols) - 1) * g
    H = top + head + len(rows) * (ph * S + g) + (78 + 19 * len(foot)) * S
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    d.text((m, 16 * S), title, font=f_title, fill=INK)
    bg = panel_bg(pw * S, ph * S)
    for c, (name, thari) in enumerate(cols):
        x = m + lab + c * (pw * S + g)
        t = d.textlength(name, font=f_head)
        if thari is not None:
            d.rounded_rectangle([x, top + 2 * S, x + t + 16 * S, top + 26 * S], radius=6 * S, fill=ACC if thari else (66, 71, 80))
            d.text((x + 8 * S, top + 5 * S), name, font=f_head, fill=(7, 17, 31) if thari else (255, 255, 255))
        else:
            d.text((x, top + 5 * S), name, font=f_head, fill=INK2)
    for r, row in enumerate(rows):
        y = top + head + r * (ph * S + g)
        d.text((m, y + 10 * S), row["name"], font=f_row, fill=INK)
        for k, ln in enumerate(row["lines"]):
            d.text((m, y + (40 + k * 22) * S), ln, font=f_num, fill=INK2 if k % 2 == 0 else INK3)
        for c, file in enumerate(row["files"]):
            x = m + lab + c * (pw * S + g)
            im.paste(bg, (x, y))
            p = Image.open(os.path.join(PAN, file)).convert("RGBA")
            if p.size != (pw * S, ph * S):
                p = p.resize((pw * S, ph * S), Image.LANCZOS)
            im.paste(p, (x, y), p)
    ly = top + head + len(rows) * (ph * S + g) + 14 * S
    lx = m + lab
    for stops, a, b, label in legends:
        d.text((lx, ly), label, font=f_small, fill=INK2)
        ramp(d, lx, ly + 20 * S, 170 * S, 8 * S, stops)
        d.text((lx, ly + 32 * S), a, font=f_small, fill=INK3)
        d.text((lx + 170 * S - d.textlength(b, font=f_small), ly + 32 * S), b, font=f_small, fill=INK3)
        lx += 420 * S
    for k, ln in enumerate(foot):
        d.text((m + lab, ly + (58 + k * 19) * S), ln, font=f_small, fill=INK3)
    im.save(path, optimize=True)
    print(path, im.size, round(os.path.getsize(path) / 1e6, 2), "MB")


fea = lambda job: json.load(open(os.path.join(FEA, f"{job}_fea.json")))
FOOT = ["Failure index from a CalculiX run of each printed part under the same load, beads and layers set as each slicer prints them.",
        "Colour: share of strength used at the load where the flat print starts to fail. Published PETG strengths; interlayer shear assumed."]

rows = []
for key, job, name in [("cone-twist", "cone_twist", "Twist, 2 N·m"), ("cone-side", "cone_side", "Side load, 50 N")]:
    mt, fe = metrics[key], fea(job)
    rows.append(dict(name=name, files=[f"{job}_flat_lines.png", f"{job}_thari_lines.png", f"{job}_flat_fea.png", f"{job}_thari_fea.png"],
                     lines=[f"Layer to load {mt['flat']['angleMedian']:.0f}° → {mt['thari']['angleMedian']:.0f}°",
                            "median, loaded zone",
                            f"First failure at {fe['ratio']:.2f}× the load", "Thari against flat"]))
figure(os.path.join(OUT, "cone_compare.png"), "Hollow cone: layer lines and failure index, flat slicer against Thari",
       [("Flat slicer", False), ("Thari", True), ("Flat slicer", False), ("Thari", True)], rows, 420, 480,
       [(FEAR, "0", "100%", "Strength used")], ["Layer lines: one every 2 mm on the outside of the part."] + FOOT)

rows = []
for key, job, name in [("bar-axial", "bar_axial", "Pull, 600 N"), ("bar-side", "bar_side", "Side load, 40 N"), ("bar-twist", "bar_twist", "Twist, 8 N·m")]:
    mt, fe = metrics[key], fea(job)
    rows.append(dict(name=name, files=[f"{job}_flat_beads.png", f"{job}_thari_beads.png", f"{job}_flat_fea.png", f"{job}_thari_fea.png"],
                     lines=[f"Bead to load {mt['flat']['beadAngleMedian']:.0f}° → {mt['thari']['beadAngleMedian']:.0f}°",
                            "median, loaded zone",
                            f"First failure at {fe['ratio']:.2f}× the load", "Thari against flat"]))
figure(os.path.join(OUT, "bar_compare.png"), "Bar, 120 × 20 × 20 mm: top-layer beads and failure index, flat slicer against Thari",
       [("Flat slicer", False), ("Thari", True), ("Flat slicer", False), ("Thari", True)], rows, 480, 320,
       [(ANGLE, "0°", "90°", "Bead angle to the load"), (FEAR, "0", "100%", "Strength used")],
       ["Beads: top layer seen from above, 18 to 62 mm from the fixed end; white arrows: load direction."] + FOOT)
