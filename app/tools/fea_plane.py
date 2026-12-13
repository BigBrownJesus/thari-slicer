"""Plane-stress check of the two-pin bracket coupon, printed flat, in CalculiX.

The coupon is pulled in its own plane and printed in flat layers, so the stress is uniform through the
thickness and a plane-stress model is exact. That allows a mesh fine enough to resolve the walls
(0.25 mm along the edges, 0.12 mm at the fillet). Two prints of the same part are compared:
  default slicer: walls along the outline, +45 / -45 infill (homogenised laminate)
  Thari:          the same walls, infill along the Thari bead directions (tools/beads_dump.mjs),
                  +45 / -45 where Thari lays plain infill
Each element is checked with in-layer Tsai-Hill in its bead frame; laminate elements ply by ply.
Load: the two pins pulled apart. Hole A is held on its bearing half; hole B takes the force as a cosine
bearing pressure. Elements within 8 mm of a pin centre are left out of the comparison.

CF-PETG: along and across the bead from Elayeb et al. 2023 (Science of Sintering 55, 259-268; 0 deg and
90 deg rasters). Shear stiffness and strength are not reported there; they are set so that the +-45 / 0-90
laminate ratios of stiffness (4.3 / 4.9 GPa) and strength (44.1 / 47.3 MPa) match Sharma and Raghavan,
CSME 2020 (ColorFabb XT-CF20). PETG: as tools/fea_printed.mjs.

usage (from app/):
  python tools/fea_plane.py --beads <thari.bin> --walls 2 --material cfpetg --out <dir>
"""
import argparse
import importlib.util
import json
import os
import re
import subprocess

import gmsh
import numpy as np
import shapely
from scipy.optimize import brentq
from scipy.spatial import cKDTree
from shapely.geometry import LinearRing, Point, Polygon

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("bp", os.path.join(HERE, "..", "..", "examples", "make_test_bracket_pin.py"))
BP = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(BP)
T, W, LA, LB, R, D = BP.T, BP.W, BP.LA, BP.LB, BP.R, BP.D
HA, HB, TAIL = np.asarray(BP.HA, float), np.asarray(BP.HB, float), BP.TAIL
U = (HB - HA) / np.linalg.norm(HB - HA)
BEAD = 0.45

PETG = dict(E1=1700.0, E2=1650.0, nu12=0.35, G12=610.0, X=55.2, Y=48.9, S12=28.2)
CF_BASE = dict(E1=4752.0, E2=1569.0, nu12=0.35, X=52.2, Y=25.4)


# ---------------------------------------------------------------- laminate theory
def q_ply(m):
    nu21 = m["nu12"] * m["E2"] / m["E1"]
    d = 1 - m["nu12"] * nu21
    return m["E1"] / d, m["E2"] / d, m["nu12"] * m["E2"] / d, m["G12"]


def q_bar(m, th):
    Q11, Q22, Q12, Q66 = q_ply(m)
    c, s = np.cos(th), np.sin(th)
    c2, s2 = c * c, s * s
    b11 = Q11 * c2 * c2 + 2 * (Q12 + 2 * Q66) * s2 * c2 + Q22 * s2 * s2
    b22 = Q11 * s2 * s2 + 2 * (Q12 + 2 * Q66) * s2 * c2 + Q22 * c2 * c2
    b12 = (Q11 + Q22 - 4 * Q66) * s2 * c2 + Q12 * (s2 * s2 + c2 * c2)
    b66 = (Q11 + Q22 - 2 * Q12 - 2 * Q66) * s2 * c2 + Q66 * (s2 * s2 + c2 * c2)
    b16 = (Q11 - Q12 - 2 * Q66) * c2 * c * s - (Q22 - Q12 - 2 * Q66) * c * s2 * s
    b26 = (Q11 - Q12 - 2 * Q66) * c * s2 * s - (Q22 - Q12 - 2 * Q66) * c2 * c * s
    return np.array([[b11, b12, b16], [b12, b22, b26], [b16, b26, b66]])


def lam_a(m, angles):
    return np.mean([q_bar(m, np.radians(a)) for a in angles], axis=0)


def to_ply(sx, sy, txy, th):
    c, s = np.cos(th), np.sin(th)
    s1 = c * c * sx + s * s * sy + 2 * c * s * txy
    s2 = s * s * sx + c * c * sy - 2 * c * s * txy
    t12 = -c * s * sx + c * s * sy + (c * c - s * s) * txy
    return s1, s2, t12


def tsai_hill(m, s1, s2, t12):
    # compression strengths taken equal to tension (no data for printed CF-PETG or PETG)
    return (s1 / m["X"]) ** 2 - s1 * s2 / m["X"] ** 2 + (s2 / m["Y"]) ** 2 + (t12 / m["S12"]) ** 2


def lam_fi(m, angles, sx, sy, txy):
    """Laminate stresses (per unit thickness) -> worst ply failure index."""
    A = lam_a(m, angles)
    eps = np.linalg.solve(A, np.vstack([sx, sy, txy]))
    worst = np.zeros_like(np.atleast_1d(sx), dtype=float)
    for a in angles:
        sg = q_bar(m, np.radians(a)) @ eps
        worst = np.maximum(worst, tsai_hill(m, *to_ply(sg[0], sg[1], sg[2], np.radians(a))))
    return worst


def lam_ex(m, angles):
    return 1 / np.linalg.inv(lam_a(m, angles))[0, 0]


def lam_strength(m, angles):
    return 1 / np.sqrt(lam_fi(m, angles, np.array([1.0]), np.array([0.0]), np.array([0.0]))[0])


def lam_constants(m, angles):
    a = np.linalg.inv(lam_a(m, angles))
    return dict(Ex=1 / a[0, 0], Ey=1 / a[1, 1], nuxy=-a[0, 1] / a[0, 0], Gxy=1 / a[2, 2])


def cf_petg(g12_scale=1.0, s12_scale=1.0):
    m = dict(CF_BASE)
    m["G12"] = brentq(lambda g: lam_ex({**m, "G12": g}, [45, -45]) / lam_ex({**m, "G12": g}, [0, 90]) - 4.3 / 4.9, 50, 20000)
    m["S12"] = brentq(lambda s: lam_strength({**m, "S12": s}, [45, -45]) / lam_strength({**m, "S12": s}, [0, 90]) - 44.1 / 47.3, 2, 2000)
    m["G12"] *= g12_scale
    m["S12"] *= s12_scale
    return m


# ---------------------------------------------------------------- geometry and mesh
def outline_rings(step=0.02):
    cx, cy = LA - W - R, W + R
    arc = [(cx + R * np.cos(a), cy + R * np.sin(a)) for a in np.linspace(0, -np.pi / 2, max(8, int(np.pi / 2 * R / step)))]
    ext = [(-TAIL, 0), (LA, 0), (LA, LB), (LA - W, LB)] + arc + [(-TAIL, W)]
    n = max(64, int(np.pi * D / step))
    holes = [[(h[0] + D / 2 * np.cos(a), h[1] + D / 2 * np.sin(a)) for a in np.linspace(0, 2 * np.pi, n, endpoint=False)] for h in (HA, HB)]
    return ext, holes


def mesh_2d(hmin, hfil, hmax, band):
    gmsh.initialize()
    gmsh.option.setNumber("General.Terminal", 0)
    gmsh.model.add("plane")
    g = gmsh.model.geo
    cx, cy = LA - W - R, W + R
    P = [g.addPoint(*xy, 0) for xy in [(-TAIL, 0), (LA, 0), (LA, LB), (LA - W, LB), (LA - W, W + R), (LA - W - R, W), (-TAIL, W)]]
    C = g.addPoint(cx, cy, 0)
    L = [g.addLine(P[0], P[1]), g.addLine(P[1], P[2]), g.addLine(P[2], P[3]), g.addLine(P[3], P[4]),
         g.addCircleArc(P[4], C, P[5]), g.addLine(P[5], P[6]), g.addLine(P[6], P[0])]
    loops = [g.addCurveLoop(L)]
    hole_curves = []
    for h in (HA, HB):
        c0 = g.addPoint(h[0], h[1], 0)
        q = [g.addPoint(h[0] + D / 2 * np.cos(a), h[1] + D / 2 * np.sin(a), 0) for a in (0, np.pi / 2, np.pi, 1.5 * np.pi)]
        arcs = [g.addCircleArc(q[i], c0, q[(i + 1) % 4]) for i in range(4)]
        hole_curves += arcs
        loops.append(g.addCurveLoop(arcs))
    g.addPlaneSurface(loops)
    g.synchronize()
    f = gmsh.model.mesh.field
    d1 = f.add("Distance")
    f.setNumbers(d1, "CurvesList", L + hole_curves)
    f.setNumber(d1, "Sampling", 600)
    t1 = f.add("Threshold")
    f.setNumber(t1, "InField", d1)
    f.setNumber(t1, "SizeMin", hmin); f.setNumber(t1, "SizeMax", hmax)
    f.setNumber(t1, "DistMin", band); f.setNumber(t1, "DistMax", band + 3)
    d2 = f.add("Distance")
    f.setNumbers(d2, "CurvesList", [L[4]])
    f.setNumber(d2, "Sampling", 300)
    t2 = f.add("Threshold")
    f.setNumber(t2, "InField", d2)
    f.setNumber(t2, "SizeMin", hfil); f.setNumber(t2, "SizeMax", hmax)
    f.setNumber(t2, "DistMin", 2.0); f.setNumber(t2, "DistMax", 5.0)
    mn = f.add("Min")
    f.setNumbers(mn, "FieldsList", [t1, t2])
    f.setAsBackgroundMesh(mn)
    for k in ("Mesh.MeshSizeExtendFromBoundary", "Mesh.MeshSizeFromPoints", "Mesh.MeshSizeFromCurvature"):
        gmsh.option.setNumber(k, 0)
    gmsh.model.mesh.generate(2)
    gmsh.model.mesh.setOrder(2)
    tags, xyz, _ = gmsh.model.mesh.getNodes()
    _, _, en = gmsh.model.mesh.getElements(2)
    gmsh.finalize()
    xy = xyz.reshape(-1, 3)[:, :2]
    idx = np.zeros(int(tags.max()) + 1, int)
    idx[tags.astype(int)] = np.arange(len(tags))
    tri = idx[np.asarray(en[0], int).reshape(-1, 6)]
    # counter-clockwise corners
    a, b, c = xy[tri[:, 0]], xy[tri[:, 1]], xy[tri[:, 2]]
    neg = ((b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (b[:, 1] - a[:, 1]) * (c[:, 0] - a[:, 0])) < 0
    tri[neg] = tri[neg][:, [0, 2, 1, 5, 4, 3]]
    return xy, tri


# ---------------------------------------------------------------- materials per element
def wall_frames(cent, walls):
    """Distance from each centroid to the outline and the outline direction there."""
    ext, holes = outline_rings()
    rings = [LinearRing(ext)] + [LinearRing(h) for h in holes]
    pts = shapely.points(cent)
    dist = np.stack([shapely.distance(rg, pts) for rg in rings])
    k = dist.argmin(0)
    d = dist.min(0)
    ang = np.zeros(len(cent))
    for i, rg in enumerate(rings):
        sel = np.where(k == i)[0]
        if not len(sel):
            continue
        s = shapely.line_locate_point(rg, pts[sel])
        p0 = shapely.get_coordinates(shapely.line_interpolate_point(rg, s - 0.02))
        p1 = shapely.get_coordinates(shapely.line_interpolate_point(rg, s + 0.02))
        ang[sel] = np.arctan2(p1[:, 1] - p0[:, 1], p1[:, 0] - p0[:, 0])
    return d, ang, d < walls * BEAD


def thari_frames(cent, size, beads_path):
    seg = np.fromfile(beads_path, dtype=np.float32).reshape(-1, 6).astype(float)
    mid = 0.5 * (seg[:, 0:2] + seg[:, 2:4])
    vec = seg[:, 2:4] - seg[:, 0:2]
    ln = np.hypot(vec[:, 0], vec[:, 1])
    ok = ln > 1e-6
    seg, mid, vec, ln = seg[ok], mid[ok], vec[ok], ln[ok]
    t = vec / ln[:, None]
    kind = seg[:, 4].astype(int)
    tree = cKDTree(mid)
    ang = np.zeros(len(cent))
    plain = np.zeros(len(cent), bool)
    empty = 0
    for e, (c, h) in enumerate(zip(cent, size)):
        near = tree.query_ball_point(c, max(0.35, 0.7 * h))
        if not near:
            plain[e] = True
            empty += 1
            continue
        near = np.asarray(near)
        st = near[(kind[near] == 0) | (kind[near] == 1)]
        lp = ln[near[kind[near] == 3]].sum()
        ls = ln[st].sum()
        if ls <= lp or ls == 0:
            plain[e] = True
            continue
        M = (ln[st, None, None] * t[st, :, None] * t[st, None, :]).sum(0)
        ang[e] = 0.5 * np.arctan2(2 * M[0, 1], M[0, 0] - M[1, 1])
    return ang, plain, empty


# ---------------------------------------------------------------- CalculiX model
def edge_loads(xy, tri, force):
    """Cosine bearing pressure on the far half of hole B, as consistent nodal forces (total = force along U)."""
    on = np.abs(np.hypot(xy[:, 0] - HB[0], xy[:, 1] - HB[1]) - D / 2) < 1e-4
    F = {}
    gp, gw = np.array([-np.sqrt(0.6), 0.0, np.sqrt(0.6)]), np.array([5, 8, 5]) / 9
    for e in tri:
        for a, b, m in ((0, 1, 3), (1, 2, 4), (2, 0, 5)):
            if not (on[e[a]] and on[e[b]]):
                continue
            X = xy[[e[a], e[m], e[b]]]
            for xi, w in zip(gp, gw):
                N = np.array([xi * (xi - 1) / 2, 1 - xi * xi, xi * (xi + 1) / 2])
                dN = np.array([xi - 0.5, -2 * xi, xi + 0.5])
                p = N @ X
                ds = np.hypot(*(dN @ X))
                n = (p - HB) / np.linalg.norm(p - HB)
                pr = max(0.0, n @ U)
                for k, node in enumerate((e[a], e[m], e[b])):
                    F[node] = F.get(node, np.zeros(2)) + N[k] * pr * n * ds * w * T
    tot = sum(v @ U for v in F.values())
    return {k: v * force / tot for k, v in F.items()}


def write_and_run(xy, tri, groups, mats, force, job, out):
    fixed = np.where((np.abs(np.hypot(xy[:, 0] - HA[0], xy[:, 1] - HA[1]) - D / 2) < 1e-4) & ((xy - HA) @ U < 0))[0]
    loads = edge_loads(xy, tri, force)
    lines = ["** Two-pin bracket, plane stress, printed-part materials. Units mm, N, MPa.", "*NODE"]
    lines += [f"{i + 1}, {p[0]:.6f}, {p[1]:.6f}" for i, p in enumerate(xy)]
    lines.append("*ELEMENT, TYPE=CPS6, ELSET=EALL")
    lines += [f"{k + 1}, " + ", ".join(str(v + 1) for v in e) for k, e in enumerate(tri)]
    for gname, (mname, ang, members) in groups.items():
        lines.append(f"*ELSET, ELSET={gname}")
        lines += [", ".join(str(v + 1) for v in members[i:i + 16]) for i in range(0, len(members), 16)]
    for mname, m in mats.items():
        lines += [f"*MATERIAL, NAME={mname}", "*ELASTIC, TYPE=ENGINEERING CONSTANTS",
                  f"{m['E1']:.3f}, {m['E2']:.3f}, {m['E2']:.3f}, {m['nu12']:.4f}, {m['nu12']:.4f}, 0.35, {m['G12']:.3f}, {m['G12']:.3f}",
                  f"{m['G12']:.3f}, 0"]
    for gname, (mname, ang, members) in groups.items():
        if ang is None:
            lines += [f"*SOLID SECTION, ELSET={gname}, MATERIAL={mname}", f"{T}"]
        else:
            c, s = np.cos(ang), np.sin(ang)
            lines += [f"*ORIENTATION, NAME=O{gname}, SYSTEM=RECTANGULAR", f"{c:.8f}, {s:.8f}, 0, {-s:.8f}, {c:.8f}, 0",
                      f"*SOLID SECTION, ELSET={gname}, MATERIAL={mname}, ORIENTATION=O{gname}", f"{T}"]
    lines += ["*BOUNDARY"] + [f"{i + 1}, 1, 2" for i in fixed]
    lines += ["*STEP", "*STATIC", "*CLOAD"]
    for node, v in loads.items():
        lines += [f"{node + 1}, 1, {v[0]:.6e}", f"{node + 1}, 2, {v[1]:.6e}"]
    lines += ["*EL PRINT, ELSET=EALL", "S", "*END STEP"]
    with open(os.path.join(out, job + ".inp"), "w") as f:
        f.write("\n".join(lines) + "\n")
    r = subprocess.run(["ccx", "-i", job], cwd=out, capture_output=True, text=True)
    dat = os.path.join(out, job + ".dat")
    if "Job finished" not in r.stdout or not os.path.exists(dat):
        raise RuntimeError(r.stdout[-3000:])
    S = np.zeros((len(tri), 3))
    cnt = np.zeros(len(tri))
    num = re.compile(r"^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)")
    with open(dat) as f:
        for line in f:
            mt = num.match(line)
            if not mt:
                continue
            e = int(mt.group(1)) - 1
            S[e] += [float(mt.group(3)), float(mt.group(4)), float(mt.group(6))]
            cnt[e] += 1
    for ext in (".dat", ".sta", ".cvg", ".frd", ".12d"):
        p = os.path.join(out, job + ext)
        if os.path.exists(p) and ext != ".dat":
            os.remove(p)
    if os.path.exists(os.path.join(out, "spooles.out")):
        os.remove(os.path.join(out, "spooles.out"))
    return S / np.maximum(cnt, 1)[:, None]


def build_groups(ply, lam, frames, bin_deg=5.0):
    """frames: per element angle or None (laminate). Returns ccx groups and materials."""
    groups, mats = {}, {"PLY": ply, "LAM": dict(E1=lam["Ex"], E2=lam["Ey"], nu12=lam["nuxy"], G12=lam["Gxy"])}
    nb = int(round(180 / bin_deg))
    keys = {}
    for e, a in enumerate(frames):
        if a is None:
            keys.setdefault("LAMG", []).append(e)
        else:
            k = int(round((np.degrees(a) % 180) / bin_deg)) % nb
            keys.setdefault(f"D{k:02d}", []).append(e)
    for gname, members in keys.items():
        if gname == "LAMG":
            groups[gname] = ("LAM", None, members)
        else:
            groups[gname] = ("PLY", np.radians(int(gname[1:]) * bin_deg), members)
    return groups, mats


def failure(S, frames, ply):
    fi = np.zeros(len(S))
    for e, a in enumerate(frames):
        if a is None:
            fi[e] = lam_fi(ply, [45, -45], np.array([S[e, 0]]), np.array([S[e, 1]]), np.array([S[e, 2]]))[0]
        else:
            fi[e] = tsai_hill(ply, S[e, 0], S[e, 1], S[e, 2])
    return fi


def main():
    global R, D
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--beads", required=True, help="Thari bead segments from tools/beads_dump.mjs")
    ap.add_argument("--walls", type=int, default=2)
    ap.add_argument("--material", choices=["petg", "cfpetg"], default="cfpetg")
    ap.add_argument("--g12-scale", type=float, default=1.0)
    ap.add_argument("--s12-scale", type=float, default=1.0)
    ap.add_argument("--force", type=float, default=100.0)
    ap.add_argument("--hmin", type=float, default=0.25)
    ap.add_argument("--hfil", type=float, default=0.12)
    ap.add_argument("--hmax", type=float, default=1.0)
    ap.add_argument("--hole", type=float, default=D, help="pin hole diameter, mm")
    ap.add_argument("--radius", type=float, default=R, help="inside fillet radius, mm (match the .frd)")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    R = a.radius
    D = a.hole
    os.makedirs(a.out, exist_ok=True)
    ply = PETG if a.material == "petg" else cf_petg(a.g12_scale, a.s12_scale)
    lam = lam_constants(ply, [45, -45])

    xy, tri = mesh_2d(a.hmin, a.hfil, a.hmax, a.walls * BEAD + 0.5)
    corners = xy[tri[:, :3]]
    cent = corners.mean(1)
    area = 0.5 * np.abs((corners[:, 1, 0] - corners[:, 0, 0]) * (corners[:, 2, 1] - corners[:, 0, 1])
                        - (corners[:, 1, 1] - corners[:, 0, 1]) * (corners[:, 2, 0] - corners[:, 0, 0]))
    size = np.sqrt(2 * area)
    dist, wang, inwall = wall_frames(cent, a.walls)
    tang, tplain, empty = thari_frames(cent, size, a.beads)

    default = [wang[e] if inwall[e] else None for e in range(len(tri))]
    thari = [wang[e] if inwall[e] else (None if tplain[e] else tang[e]) for e in range(len(tri))]
    res = {"material": a.material, "ply": {k: round(v, 2) for k, v in ply.items()},
           "laminate45": {k: round(v, 3) for k, v in lam.items()}, "walls": a.walls, "force": a.force,
           "elements": int(len(tri)), "nodes": int(len(xy)),
           "thariInfill": {"steeredAreaPct": round(100 * area[~inwall & ~tplain].sum() / area[~inwall].sum(), 1),
                           "noBeadElements": int(empty)}}
    keep = (np.hypot(cent[:, 0] - HA[0], cent[:, 1] - HA[1]) > 8) & (np.hypot(cent[:, 0] - HB[0], cent[:, 1] - HB[1]) > 8)
    for name, frames in (("default", default), ("thari", thari)):
        groups, mats = build_groups(ply, lam, frames)
        S = write_and_run(xy, tri, groups, mats, a.force, f"plane_{name}", a.out)
        fi = failure(S, frames, ply)
        fk = np.where(keep, fi, 0)
        e = int(fk.argmax())
        order = np.argsort(-fk)
        acc, wsum, k = 0.0, 0.0, 0
        while acc < 1.0 and k < len(order):
            acc += area[order[k]]; wsum += fk[order[k]] * area[order[k]]; k += 1
        top = wsum / acc
        res[name] = {"peakFI": float(fk[e]), "worst1mm2FI": float(top),
                     "firstFailureN_peak": float(a.force / np.sqrt(fk[e])),
                     "firstFailureN_1mm2": float(a.force / np.sqrt(top)),
                     "peakAt": [round(float(cent[e, 0]), 2), round(float(cent[e, 1]), 2)],
                     "peakIn": "wall" if inwall[e] else ("plain infill" if frames[e] is None else "steered infill"),
                     "wallPeakFI": float(np.where(keep & inwall, fi, 0).max()) if inwall.any() else 0.0,
                     "infillPeakFI": float(np.where(keep & ~inwall, fi, 0).max())}
    d, t = res["default"], res["thari"]
    res["ratio_peak"] = round(np.sqrt(d["peakFI"] / t["peakFI"]), 3)
    res["ratio_1mm2"] = round(np.sqrt(d["worst1mm2FI"] / t["worst1mm2FI"]), 3)
    res["radius"] = R
    with open(os.path.join(a.out, f"plane_{a.material}_w{a.walls}_r{R}_g{a.g12_scale}_s{a.s12_scale}.json"), "w") as f:
        json.dump(res, f, indent=1)
    print(json.dumps({k: res[k] for k in ("material", "walls", "elements", "ratio_peak", "ratio_1mm2")}),
          "| default", round(d["firstFailureN_1mm2"]), "N in", d["peakIn"], "at", d["peakAt"],
          "| thari", round(t["firstFailureN_1mm2"]), "N in", t["peakIn"], "at", t["peakAt"],
          "| steered", res["thariInfill"]["steeredAreaPct"], "%")


if __name__ == "__main__":
    main()
