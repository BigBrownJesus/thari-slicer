"""Compose the step-by-step comparison: flat slicer (left) against Thari (right), one case at a time.

Per case: the twin printing the part, a close-up (top-layer beads, or layer lines on the cone), then the
CalculiX failure index of both printed parts under the same load. Intro and summary cards.
usage: python tools/compose_story.py <frames_dir> <fea_dir> <out.gif> <out.mp4> [--scale-mp4 2]
Needs Pillow and ffmpeg.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile

from PIL import Image, ImageDraw, ImageFont

FR, FEA, GIF, MP4 = sys.argv[1:5]
FPS = 8
metrics = json.load(open(os.path.join(FR, "metrics.json")))
FONT = "/usr/share/fonts/opentype/inter/Inter-{}.otf"
INK, INK2, INK3 = (236, 238, 241), (172, 178, 187), (126, 133, 143)
BG, PANEL_TOP, PANEL_BOT, ACC, GREYTAG = (17, 18, 20), (32, 34, 39), (20, 21, 24), (74, 144, 255), (66, 71, 80)
ANGLE = [(0, (74, 144, 255)), (0.22, (108, 192, 255)), (0.5, (242, 179, 61)), (1, (255, 77, 77))]
FEAR = [(0, (31, 63, 191)), (0.25, (31, 159, 224)), (0.5, (60, 196, 106)), (0.75, (242, 210, 48)), (1, (232, 56, 44))]


def fea(job):
    return json.load(open(os.path.join(FEA, f"{job}_fea.json")))


CASES = [
    dict(key="pull", short="Bar, pull", job="bar_axial", n="1 / 4", title="Bar, pulled along its length, 600 N",
         sub="120 × 20 × 20 mm PETG bar, one end fixed. The load runs along the bar.",
         close="beads", close_cap=["Top layer from above, white arrows along the load.",
                                   "Flat: every bead crosses the load at 45°. Thari: the beads run along it."],
         fea_cap="the beads run along the load; the layers are flat in both."),
    dict(key="side", short="Bar, side load", job="bar_side", n="2 / 4", title="Bar, pushed sideways at the free end, 40 N",
         sub="The bar bends. The load runs along its two long sides; the middle carries little.",
         close="beads", close_cap=["Top layer from above. The load runs along the two long edges; grey carries little.",
                                   "Flat: the beads cross it at 45°. Thari: they run along it."],
         fea_cap="the gain is bead direction only; the layers are flat in both."),
    dict(key="twist", short="Bar, twist", job="bar_twist", n="3 / 4", title="Bar, twisted, 8 N·m",
         sub="Twist runs the load at 45° round the bar, on all four faces.",
         close="beads", close_cap=["Top layer from above. Flat: this layer crosses the load at 90°, the next runs with it.",
                                   "Thari: every layer runs with it. On the side faces both stay at 45° to the load."],
         fea_cap="both fail on the side faces, across flat layers. A solid bar cannot take helical layers."),
    dict(key="cone", short="Cone, twist", job="cone_twist", n="4 / 4", title="Hollow cone, twisted, 2 N·m",
         sub="3 mm wall. Twist runs the load as a 45° helix round the wall.",
         close="lines", close_cap=["Layer lines on the outside, one every 2 mm. Flat: the layers stack straight up,",
                                   "so the twist crosses every joint. Thari: the layers wind as a helix with the load."],
         fea_cap="flat layers fail across the joints near the tip; Thari's helical layers carry the twist."),
]


class Card:
    def __init__(self, s):
        self.s = s
        self.pw, self.ph, self.m, self.g = 600 * s, 400 * s, 15 * s, 10 * s
        self.head, self.foot = 100 * s, 92 * s
        self.W = self.m * 2 + self.pw * 2 + self.g
        self.H = self.head + self.ph + self.foot
        f = lambda w, z: ImageFont.truetype(FONT.format(w), z * s)
        self.f_title, self.f_sub, self.f_tag, self.f_small, self.f_cap, self.f_big, self.f_n = (
            f("SemiBold", 24), f("Regular", 16), f("SemiBold", 15), f("Regular", 13), f("Regular", 16), f("SemiBold", 19), f("Medium", 15))
        bg = Image.new("RGB", (self.pw, self.ph))
        d = ImageDraw.Draw(bg)
        for y in range(self.ph):
            t = y / (self.ph - 1)
            d.line([(0, y), (self.pw, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(PANEL_TOP, PANEL_BOT)))
        self.panel_bg = bg

    def ramp(self, d, x, y, w, h, stops):
        for i in range(w):
            t = i / max(w - 1, 1)
            for j in range(1, len(stops)):
                if t <= stops[j][0]:
                    (t0, a), (t1, b) = stops[j - 1], stops[j]
                    u = (t - t0) / (t1 - t0)
                    d.line([(x + i, y), (x + i, y + h)], fill=tuple(round(p + (q - p) * u) for p, q in zip(a, b)))
                    break

    def frame(self, case, panels, cap, legend, metric):
        s = self.s
        im = Image.new("RGB", (self.W, self.H), BG)
        d = ImageDraw.Draw(im)
        tw = d.textlength(case["n"], font=self.f_n)
        d.rounded_rectangle([self.m, 18 * s, self.m + tw + 16 * s, 44 * s], radius=6 * s, fill=(44, 48, 56))
        d.text((self.m + 8 * s, 22 * s), case["n"], font=self.f_n, fill=INK2)
        d.text((self.m + tw + 28 * s, 16 * s), case["title"], font=self.f_title, fill=INK)
        d.text((self.m, 60 * s), case["sub"], font=self.f_sub, fill=INK2)
        for i, (mode, name, sub) in enumerate([("flat", "Flat slicer", "flat layers, ±45° lines"), ("thari", "Thari", "layers and beads from the FEA")]):
            x, y = self.m + i * (self.pw + self.g), self.head
            im.paste(self.panel_bg, (x, y))
            fr = panels[i]
            if fr.size != (self.pw, self.ph):
                fr = fr.resize((self.pw, self.ph), Image.LANCZOS)
            im.paste(fr, (x, y), fr)
            t = d.textlength(name, font=self.f_tag)
            d.rounded_rectangle([x + 10 * s, y + 10 * s, x + 22 * s + t, y + 34 * s], radius=6 * s, fill=ACC if mode == "thari" else GREYTAG)
            d.text((x + 16 * s, y + 13 * s), name, font=self.f_tag, fill=(7, 17, 31) if mode == "thari" else (255, 255, 255))
            d.text((x + 30 * s + t, y + 14 * s), sub, font=self.f_small, fill=INK3)
            if metric:
                txt = metric[i]
                tw2 = d.textlength(txt, font=self.f_big)
                d.rounded_rectangle([x + 10 * s, y + self.ph - 42 * s, x + 26 * s + tw2, y + self.ph - 10 * s], radius=7 * s, fill=(16, 17, 20))
                d.text((x + 18 * s, y + self.ph - 38 * s), txt, font=self.f_big, fill=INK)
        fy = self.head + self.ph + 12 * s
        # caption wrapped to the width left of the legend; first sentence brighter
        maxw = self.W - 2 * self.m - (190 * s if legend else 0)
        lines, cur = [], ""
        for word in " ".join(cap).split():
            t = (cur + " " + word).strip()
            if d.textlength(t, font=self.f_cap) > maxw and cur:
                lines.append(cur)
                cur = word
            else:
                cur = t
        if cur:
            lines.append(cur)
        for k, line in enumerate(lines[:3]):
            d.text((self.m, fy + k * 24 * s), line, font=self.f_cap, fill=INK if k == 0 else INK2)
        if legend:
            stops, l0, l1, label = legend
            lw = 150 * s
            lx = self.W - self.m - lw
            d.text((lx, fy - 2 * s), label, font=self.f_small, fill=INK3)
            self.ramp(d, lx, fy + 18 * s, lw, 8 * s, stops)
            d.text((lx, fy + 30 * s), l0, font=self.f_small, fill=INK3)
            d.text((lx + lw - d.textlength(l1, font=self.f_small), fy + 30 * s), l1, font=self.f_small, fill=INK3)
        return im

    def text_card(self, title, lines, legend=False, table=None, note=None):
        s = self.s
        im = Image.new("RGB", (self.W, self.H), BG)
        d = ImageDraw.Draw(im)
        y = 70 * s
        d.text((60 * s, y), title, font=self.f_title.font_variant(size=30 * s), fill=INK)
        y += 64 * s
        for ln in lines:
            d.text((60 * s, y), ln, font=self.f_sub.font_variant(size=18 * s), fill=INK2)
            y += 32 * s
        if table:
            y += 6 * s
            cols = [60 * s, 330 * s, 700 * s]
            for r, row in enumerate(table):
                f = self.f_tag.font_variant(size=17 * s) if r == 0 else self.f_sub.font_variant(size=18 * s)
                for c, cell in enumerate(row):
                    d.text((cols[c], y), cell, font=f, fill=INK3 if r == 0 else (INK if c != 2 else (120, 180, 255)))
                y += (34 if r else 30) * s
                if r == 0:
                    d.line([(60 * s, y - 4 * s), (self.W - 60 * s, y - 4 * s)], fill=(60, 64, 72), width=s)
        if legend:
            y += 24 * s
            d.text((60 * s, y), "Bead colour: angle between the bead and the load", font=self.f_sub, fill=INK2)
            self.ramp(d, 60 * s, y + 32 * s, 220 * s, 10 * s, ANGLE)
            for t, lab in ((0, "0°, along the load"), (1, "90°, across it")):
                tx = 60 * s + (0 if t == 0 else 220 * s - d.textlength(lab, font=self.f_small))
                d.text((tx, y + 48 * s), lab, font=self.f_small, fill=INK3)
            d.rectangle([310 * s, y + 34 * s, 330 * s, y + 40 * s], fill=(107, 115, 128))
            d.text((340 * s, y + 28 * s), "grey: low stress", font=self.f_small, fill=INK3)
        if note:
            d.text((60 * s, self.H - 56 * s), note, font=self.f_small.font_variant(size=14 * s), fill=INK3)
        return im


def load(key, mode, kind, i):
    return Image.open(os.path.join(FR, f"{key}_{mode}_{kind}_{i:03d}.png")).convert("RGBA")


def build(s):
    cd = Card(s)
    out = []
    add = lambda im, n=1: out.extend([im] * n)
    add(cd.text_card("Flat slicer against Thari", [
        "Four parts, each sliced twice from the same FEA result: a normal flat slicer on the left,",
        "Thari on the right. Each part is shown printing on the 5-axis twin, then close up, then in a",
        "CalculiX run of both printed parts under the same load.",
    ], legend=True), 40)
    rows = [("Case", "Bead to load, flat → Thari", "First failure, Thari / flat")]
    for c in CASES:
        m = metrics[c["key"]]
        f = fea(c["job"])
        ratio = f["ratio"]
        bf, bt = m["flat"]["beadAngleMedian"], m["thari"]["beadAngleMedian"]
        # 1 wide: the twin printing
        n_w = len([x for x in os.listdir(FR) if x.startswith(f"{c['key']}_flat_wide_")])
        cap_w = ["Both slicers print the same part on the 5-axis twin. The white arrow is the load.",
                 "Colour: angle between each bead and the load." if c["key"] != "cone" else
                 "Thari tilts and turns the head to lay the helical layers; the flat slicer keeps it vertical."]
        leg_a = (ANGLE, "0°", "90°", "Bead to load")
        for i in range(n_w):
            fr = cd.frame(c, [load(c["key"], "flat", "wide", i), load(c["key"], "thari", "wide", i)], cap_w, leg_a, None)
            add(fr, 3 if i == 0 else (5 if i == n_w - 1 else 1))
        # 2 close-up
        if c["close"] == "beads":
            n_b = len([x for x in os.listdir(FR) if x.startswith(f"{c['key']}_flat_beads_")])
            met = [f"bead to load {bf:.0f}°", f"bead to load {bt:.0f}°"]
            for i in range(n_b):
                last = i == n_b - 1
                fr = cd.frame(c, [load(c["key"], "flat", "beads", i), load(c["key"], "thari", "beads", i)], c["close_cap"], leg_a, met if last else None)
                add(fr, 14 if last else 1)
        else:
            lf, lt = m["flat"]["angleMedian"], m["thari"]["angleMedian"]
            fr = cd.frame(c, [load(c["key"], "flat", "lines", 0), load(c["key"], "thari", "lines", 0)], c["close_cap"], None,
                          [f"layer to load {lf:.0f}°", f"layer to load {lt:.0f}°"])
            add(fr, 30)
        # 3 FEA
        used_t = 100 / ratio
        cap_f = [f"CalculiX run of both printed parts under the same load: Thari first fails at {ratio:.2f}× the load.",
                 f"Colour: share of strength used at the load where the flat print starts to fail. {c['fea_cap'][0].upper() + c['fea_cap'][1:]}"]
        fr = cd.frame(c, [load(c["key"], "flat", "fea", 0), load(c["key"], "thari", "fea", 0)], cap_f,
                      (FEAR, "0", "100%", "Strength used"), ["strength used 100%", f"strength used {used_t:.0f}%"])
        add(fr, 30)
        rows.append((c["short"], f"{bf:.0f}° → {bt:.0f}°", f"{ratio:.2f}×"))
    add(cd.text_card("What changes", [
        "Bead direction alone is worth about 13% on these parts. Turning the layers is what doubles it.",
    ], table=rows, note="Model prediction from published PETG strengths, with the interlayer shear strength assumed. Coupon tests set the real numbers."), 48)
    return out


tmp = tempfile.mkdtemp()
for i, im in enumerate(build(1)):
    im.save(os.path.join(tmp, f"f{i:04d}.png"))
subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", os.path.join(tmp, "f%04d.png"),
                "-vf", "split[a][b];[a]palettegen=max_colors=160:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle",
                "-loop", "0", GIF], check=True)
shutil.rmtree(tmp)
tmp = tempfile.mkdtemp()
for i, im in enumerate(build(2)):
    im.save(os.path.join(tmp, f"f{i:04d}.png"))
subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", os.path.join(tmp, "f%04d.png"),
                "-vf", "fps=24,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-movflags", "+faststart", MP4], check=True)
shutil.rmtree(tmp)
print(GIF, round(os.path.getsize(GIF) / 1e6, 2), "MB;", MP4, round(os.path.getsize(MP4) / 1e6, 2), "MB")
