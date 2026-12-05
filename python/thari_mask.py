#!/usr/bin/env python3
"""Thari Slicer 1A, Python reference: FEA results to vector mask.

Input, one or more files, each one load case:
  .frd  CalculiX results. PrePoMax runs CalculiX, so its .frd (in the PrePoMax
        work folder) reads directly. Needs stress field output (S), which is on
        by default.
  .csv  Any FEA package. Columns x, y, z, sxx, syy, szz, sxy, syz, szx in mm and
        MPa, one row per node. Common aliases (s11, s12, txy, ...) are accepted.
        Export the stress TENSOR components. Von Mises has no direction and
        cannot make a mask.

Output, per input, in --out:
  <name>_mask.csv   x, y, z, dx, dy, dz, flag, stress, sign, confidence
  <name>_mask.npz   same arrays, read by the slicer stage
  <name>_mask.json  summary
  <name>_mask.png   preview
and masks_preview.png with all inputs stacked for comparison.

Direction rule, tension first: FDM parts fail by layers separating under
tension, so the bead direction follows the largest tensile principal stress
sigma1. A node that is dominantly in compression (sigma1 < tension_ratio x
|sigma3|) follows sigma3 instead. Directions are axes, d and -d are the same;
the sign is fixed so dz >= 0.

flag = 1 where the chosen principal stress >= flag_frac x reference. The
reference is the 95th percentile, so singular hot spots at fixtures and load
points do not set the scale. The slicer keeps standard layers where flag = 0.

confidence = gap between the chosen principal stress and the nearest other
one, divided by the chosen one. Near 0 means two principal stresses are equal
and the direction is undefined at that node.

The mask is in the FEA model's coordinate frame. The STL handed to the slicer
must share that frame and units.

Usage:
    python thari_mask.py cone_twist.frd cone_side.frd --out masks
"""
import argparse
import csv
import json
import os
import re

import numpy as np

FLOAT = re.compile(r"[-+]?\d+\.\d*(?:[Ee][-+]?\d+|[-+]\d{3})?")
ALIASES = {
    "x": ("x", "coordx", "xcoord", "posx"),
    "y": ("y", "coordy", "ycoord", "posy"),
    "z": ("z", "coordz", "zcoord", "posz"),
    "sxx": ("sxx", "s11", "sx", "sigmaxx", "normalx"),
    "syy": ("syy", "s22", "sy", "sigmayy", "normaly"),
    "szz": ("szz", "s33", "sz", "sigmazz", "normalz"),
    "sxy": ("sxy", "s12", "s21", "syx", "txy", "tauxy", "shearxy"),
    "syz": ("syz", "s23", "s32", "szy", "tyz", "tauyz", "shearyz"),
    "szx": ("szx", "s31", "s13", "sxz", "tzx", "txz", "tauzx", "tauxz", "shearzx", "shearxz"),
}
STRESS_ORDER = ("sxx", "syy", "szz", "sxy", "syz", "szx")


# ---------------------------------------------------------------- readers

def _floats(text):
    out = []
    for tok in FLOAT.findall(text):
        if "E" not in tok.upper() and re.search(r"\d[-+]\d{3}$", tok):
            tok = tok[:-4] + "E" + tok[-4:]          # Fortran drops the E on 3-digit exponents
        out.append(float(tok))
    return out


def read_frd(path, step=-1):
    """Nodal coordinates and stress tensors from an ASCII CalculiX .frd.

    step selects the STRESS block when the file holds several (steps or
    increments); -1 is the last one.
    """
    nodes = {}
    stress_blocks = []
    state, comps, data = None, [], None
    with open(path, "r", errors="replace") as f:
        for raw in f:
            line = raw.rstrip()
            key = line[:3]
            head = line.lstrip()
            if head.startswith("2C"):
                if line.split()[-1] == "2":
                    raise ValueError(f"{path}: binary .frd; rerun with ASCII output or export a CSV")
                state = "nodes"
            elif head.startswith("3C"):
                state = "elements"
            elif head.startswith("100C"):
                state, comps, data = "header", [], None
            elif key == " -4" and state == "header":
                name = line.split()[1]
                if name.upper() == "STRESS":
                    state, data = "stress", {}
                else:
                    state = "skip"
            elif key == " -5" and state == "stress":
                comps.append(line.split()[1].lower())
            elif key == " -1" and state in ("nodes", "stress"):
                m = re.match(r" -1\s*(\d+)(.*)$", line)
                nid, vals = int(m.group(1)), _floats(m.group(2))
                if state == "nodes":
                    nodes[nid] = vals[:3]
                else:
                    data[nid] = vals[:6]
            elif key == " -3":
                if state == "stress":
                    stress_blocks.append((comps[:6], data))
                state = None
    if not stress_blocks:
        raise ValueError(f"{path}: no STRESS block; request stress (S) field output in the FEA step")
    comps, data = stress_blocks[step]
    order = [comps.index(c) for c in STRESS_ORDER]
    ids = np.fromiter(data.keys(), dtype=np.int64)
    s6 = np.array(list(data.values()))[:, order]
    xyz = np.array([nodes[i] for i in ids])
    return xyz, s6, len(stress_blocks)


def read_csv(path):
    """Nodal coordinates and stress tensors from a CSV export."""
    with open(path, newline="", errors="replace") as f:
        sample = f.read(4096)
        f.seek(0)
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t")
        rows = list(csv.reader(f, dialect))
    norm = [re.sub(r"[^a-z0-9]", "", h.lower().split("(")[0].split("[")[0]) for h in rows[0]]
    col = {}
    for key, names in ALIASES.items():
        hit = [i for i, h in enumerate(norm) if h in names]
        if not hit:
            raise ValueError(f"{path}: no column for {key}; headers seen: {rows[0]}")
        col[key] = hit[0]
    body = np.array([[float(r[col[k]]) for k in ("x", "y", "z") + STRESS_ORDER]
                     for r in rows[1:] if r and r[0].strip()])
    return body[:, :3], body[:, 3:], 1


# ---------------------------------------------------------------- mask

def compute_mask(xyz, s6, flag_frac=0.3, tension_ratio=0.5, ref_pct=95.0):
    sxx, syy, szz, sxy, syz, szx = s6.T
    T = np.stack([np.stack([sxx, sxy, szx], -1),
                  np.stack([sxy, syy, syz], -1),
                  np.stack([szx, syz, szz], -1)], -2)
    w, v = np.linalg.eigh(T)                        # ascending: w[:,0] = sigma3, w[:,2] = sigma1
    s1, s3 = w[:, 2], w[:, 0]
    use_tension = (s1 > 0) & (s1 >= tension_ratio * np.abs(s3))
    pick = np.where(use_tension, 2, 0)
    n = len(w)
    lam = w[np.arange(n), pick]
    d = v[np.arange(n), :, pick]
    flip = (d[:, 2] < -1e-9) | ((np.abs(d[:, 2]) <= 1e-9) & (d[:, 0] < 0))
    d[flip] *= -1.0
    mag = np.abs(lam)
    others = np.where(pick[:, None] == 2, w[:, :2], w[:, 1:])
    gap = np.min(np.abs(others - lam[:, None]), axis=1)
    conf = np.clip(gap / np.maximum(mag, 1e-12), 0.0, 1.0)
    ref = float(np.percentile(mag, ref_pct))
    flag = (mag >= flag_frac * ref).astype(np.int8)
    return {"points": xyz.astype(float), "dirs": d, "flag": flag, "stress": mag,
            "sign": np.sign(lam).astype(np.int8), "confidence": conf, "reference": ref}


def summary(mask, name, source, n_blocks, flag_frac, tension_ratio):
    f = mask["flag"] == 1
    return {
        "case": name, "source": os.path.basename(source), "stress_blocks_in_file": n_blocks,
        "nodes": int(len(f)), "flagged_nodes": int(f.sum()),
        "flagged_pct": round(100.0 * f.mean(), 1),
        "flagged_tension_pct": round(100.0 * (f & (mask["sign"] > 0)).sum() / max(f.sum(), 1), 1),
        "low_confidence_flagged_pct": round(100.0 * (f & (mask["confidence"] < 0.1)).sum() / max(f.sum(), 1), 1),
        "reference_stress_MPa": round(mask["reference"], 4),
        "flag_threshold_MPa": round(flag_frac * mask["reference"], 4),
        "flag_frac": flag_frac, "tension_ratio": tension_ratio,
        "max_stress_MPa": round(float(mask["stress"].max()), 4),
    }


def write_mask(mask, stem):
    np.savez_compressed(stem + ".npz", **{k: v for k, v in mask.items() if k != "reference"},
                        reference=mask["reference"])
    with open(stem + ".csv", "w", newline="") as f:
        wr = csv.writer(f)
        wr.writerow(["x", "y", "z", "dx", "dy", "dz", "flag", "stress", "sign", "confidence"])
        for p, d, fl, s, sg, c in zip(mask["points"], mask["dirs"], mask["flag"],
                                      mask["stress"], mask["sign"], mask["confidence"]):
            wr.writerow([f"{p[0]:.4f}", f"{p[1]:.4f}", f"{p[2]:.4f}", f"{d[0]:.5f}", f"{d[1]:.5f}",
                         f"{d[2]:.5f}", int(fl), f"{s:.5g}", int(sg), f"{c:.3f}"])


def load_mask(path):
    """Read a mask .npz written by this script."""
    z = np.load(path)
    return {k: z[k] for k in z.files}


def sample_mask(mask, query, k=8):
    """Mask at arbitrary points: nearest k nodes, direction from the averaged
    structure tensor d x d (sign-free), flag by majority, stress by mean."""
    from scipy.spatial import cKDTree
    tree = cKDTree(mask["points"])
    _, idx = tree.query(query, k=k)
    D = mask["dirs"][idx]                                   # (m, k, 3)
    S = np.einsum("mki,mkj->mij", D, D)
    _, vec = np.linalg.eigh(S)
    d = vec[:, :, 2]
    d[d[:, 2] < 0] *= -1.0
    flag = (mask["flag"][idx].mean(axis=1) >= 0.5).astype(np.int8)
    return d, flag, mask["stress"][idx].mean(axis=1)


# ---------------------------------------------------------------- preview

def _subsample(points, n_cells=28):
    span = np.ptp(points, axis=0).max()
    vox = span / n_cells
    keys = np.floor((points - points.min(axis=0)) / vox).astype(np.int64)
    _, first = np.unique(keys, axis=0, return_index=True)
    return first, vox


def _draw(ax, mask, sel, vox, view):
    p = mask["points"][sel]
    d = mask["dirs"][sel]
    c = p.mean(axis=0) if len(p) else np.zeros(3)
    axis = 1 if view == "y" else 0
    front = p[:, axis] >= mask["points"][:, axis].mean()
    half = 0.42 * vox
    groups = (
        ("unloaded (flag 0)", (mask["flag"][sel] == 0) & front, "#c8c8c8", 0.7),
        ("loaded, tension", (mask["flag"][sel] == 1) & (mask["sign"][sel] > 0) & front, "#d1495b", 1.4),
        ("loaded, compression", (mask["flag"][sel] == 1) & (mask["sign"][sel] < 0) & front, "#2e6fba", 1.4),
    )
    for label, m, col, lw in groups:
        if not m.any():
            ax.plot([], [], [], color=col, lw=lw, label=label)
            continue
        a, b = p[m] - half * d[m], p[m] + half * d[m]
        xs = np.stack([a[:, 0], b[:, 0], np.full(len(a), np.nan)], 1).ravel()
        ys = np.stack([a[:, 1], b[:, 1], np.full(len(a), np.nan)], 1).ravel()
        zs = np.stack([a[:, 2], b[:, 2], np.full(len(a), np.nan)], 1).ravel()
        ax.plot(xs, ys, zs, color=col, lw=lw, label=label)
    lo, hi = mask["points"].min(axis=0), mask["points"].max(axis=0)
    mid, r = (lo + hi) / 2, (hi - lo).max() / 2
    ax.set_xlim(mid[0] - r, mid[0] + r)
    ax.set_ylim(mid[1] - r, mid[1] + r)
    ax.set_zlim(mid[2] - r, mid[2] + r)
    ax.set_box_aspect((1, 1, 1))
    ax.view_init(elev=8, azim=90 if view == "y" else 0)
    ax.set_axis_off()


def preview(cases, path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig = plt.figure(figsize=(9, 4.6 * len(cases)))
    for row, (name, mask, info) in enumerate(cases):
        sel, vox = _subsample(mask["points"])
        for col, view in enumerate(("y", "x")):
            ax = fig.add_subplot(len(cases), 2, 2 * row + col + 1, projection="3d", proj_type="ortho")
            _draw(ax, mask, sel, vox, view)
            ax.set_title(f"{name}: seen from +{view}", fontsize=11)
        if row == 0:
            ax.legend(loc="upper right", fontsize=8, frameon=False)
        fig.text(0.5, 1 - (row + 1) / len(cases) + 0.012,
                 f"{info['flagged_pct']}% of nodes loaded (>= {info['flag_threshold_MPa']:.3g} MPa), "
                 f"{info['flagged_tension_pct']}% of those in tension",
                 ha="center", fontsize=9, color="#555555")
    fig.suptitle("Vector mask: bead direction per node from FEA principal stress", fontsize=12)
    fig.tight_layout(rect=(0, 0.01, 1, 0.97))
    fig.savefig(path, dpi=150)
    plt.close(fig)


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("inputs", nargs="+", help=".frd or .csv files, one per load case")
    ap.add_argument("--out", default="masks", help="output folder")
    ap.add_argument("--flag-frac", type=float, default=0.3,
                    help="loaded-zone threshold as a fraction of the 95th-percentile stress (default 0.3)")
    ap.add_argument("--tension-ratio", type=float, default=0.5,
                    help="follow sigma1 where sigma1 >= this x |sigma3| (default 0.5)")
    ap.add_argument("--step", type=int, default=-1, help="which STRESS block in a .frd, -1 = last")
    ap.add_argument("--no-preview", action="store_true")
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    cases = []
    for src in args.inputs:
        name = os.path.splitext(os.path.basename(src))[0]
        if src.lower().endswith(".frd"):
            xyz, s6, nb = read_frd(src, args.step)
        else:
            xyz, s6, nb = read_csv(src)
        mask = compute_mask(xyz, s6, args.flag_frac, args.tension_ratio)
        info = summary(mask, name, src, nb, args.flag_frac, args.tension_ratio)
        stem = os.path.join(args.out, f"{name}_mask")
        write_mask(mask, stem)
        with open(stem + ".json", "w") as f:
            json.dump(info, f, indent=2)
        if not args.no_preview:
            preview([(name, mask, info)], stem + ".png")
        cases.append((name, mask, info))
        print(f"{name}: {info['nodes']} nodes, {info['flagged_pct']}% loaded, "
              f"{info['flagged_tension_pct']}% of loaded in tension, "
              f"{info['low_confidence_flagged_pct']}% of loaded with undefined direction -> {stem}.*")
    if len(cases) > 1 and not args.no_preview:
        preview(cases, os.path.join(args.out, "masks_preview.png"))


if __name__ == "__main__":
    main()
