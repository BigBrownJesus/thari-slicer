#!/usr/bin/env python3
"""Thari Slicer 1A, Python reference: vector mask to curved layers.

Inputs
  --mesh  the FEA results file (.frd); its tetrahedra (C3D4, or the corner
          nodes of C3D10) become the slicing mesh, so stress, layers and paths
          live on one mesh
  --mask  <case>_mask.npz from stage 1

Method, after S3-Slicer (Zhang, Fang et al., SIGGRAPH Asia 2022)
  1. Per tetrahedron: mask direction d and loaded flag from its own nodes
     (top eigenvector of the summed d x d; loaded if half its nodes are flagged).
  2. Layer direction field n (layer normal = local build direction), by
     local/global iteration:
       local, project n onto the feasible set
         strength, loaded tets:  |n . d| <= sin(beta), so the bead direction d
                                 lies in the layer
         support-free, skin tets: n . f >= -sin(overhang) for every boundary
                                 face normal f (faces on the bed excepted)
       global, average with face neighbours, keeping the local target with
         weight w_fid; unloaded interior tets lean to +z (planar layers)
  3. Layer field G by least squares, grad G -> n at unit magnitude, so G reads
     as mm of build height. Optional seam for closed sections: G may step by
     Delta across a half-plane through an axis, which allows helical
     (multi-start) layers that a single-valued field cannot represent. Delta is
     rounded to a whole number of layers so every layer joins itself across
     the seam.
  4. Layers: iso-surfaces of G every --layer mm, by marching tetrahedra.

Outputs, in --out
  <case>_layers.npz   corner nodes, tets, G, seam data, per-tet n and d, layer
                      triangles with layer index (read by stage 2b)
  <case>_layers.json  metrics against planar layers
  <case>_layers.obj   every 5th layer, for viewing in any mesh viewer
  <case>_layers.png   layer lines on the part skin

Usage
  python thari_layers.py --mesh cone_twist.frd --mask masks/cone_twist_mask.npz --seam auto
"""
import argparse
import json
import math
import os
import re

import numpy as np
import scipy.sparse as sp
import scipy.sparse.linalg as spla

from thari_mask import load_mask

TET_TYPES = {3: "C3D4", 6: "C3D10"}
FLOAT = re.compile(r"[-+]?\d+\.\d*(?:[Ee][-+]?\d+)?")


# ---------------------------------------------------------------- mesh

def read_frd_mesh(path):
    nodes, elems = {}, []
    state, cur = None, None
    with open(path, "r", errors="replace") as f:
        for raw in f:
            line = raw.rstrip()
            head, key = line.lstrip(), line[:3]
            if head.startswith("2C"):
                state = "nodes"
            elif head.startswith("3C"):
                state = "elems"
            elif head.startswith("1PSTEP") or head.startswith("100C"):
                break
            elif key == " -1" and state == "nodes":
                m = re.match(r" -1\s*(\d+)(.*)$", line)
                nodes[int(m.group(1))] = [float(v) for v in FLOAT.findall(m.group(2))[:3]]
            elif key == " -1" and state == "elems":
                cur = [int(line.split()[2]), []]
                elems.append(cur)
            elif key == " -2" and state == "elems":
                cur[1].extend(int(t) for t in line.split()[1:])
            elif key == " -3":
                state = None
    npe = {3: 4, 6: 10}
    full = [e[1][:npe[e[0]]] for e in elems if e[0] in TET_TYPES]
    skipped = len(elems) - len(full)
    if not full:
        raise ValueError(f"{path}: no tetrahedral elements (C3D4 / C3D10); Thari Slicer 1A slices tet meshes only")
    tets = np.array([f[:4] for f in full])
    ids = np.unique(tets)
    idx = {nid: i for i, nid in enumerate(ids)}
    T = np.vectorize(idx.get)(tets)
    X = np.array([nodes[i] for i in ids], dtype=float)
    # every node of every element (corners and mid-side), for the element mask
    elem_nodes = [np.array([nodes[i] for i in f]) for f in full]
    return X, T, skipped, elem_nodes


def element_mask(mask, elem_nodes):
    """Per element: direction = top eigenvector of the summed d x d over the
    element's own nodes (sign-free), loaded = at least half its nodes flagged."""
    from scipy.spatial import cKDTree
    tree = cKDTree(mask["points"])
    counts = np.array([len(e) for e in elem_nodes])
    _, idx = tree.query(np.concatenate(elem_nodes))
    owner = np.repeat(np.arange(len(elem_nodes)), counts)
    D = mask["dirs"][idx]
    S = np.zeros((len(elem_nodes), 3, 3))
    np.add.at(S, owner, np.einsum("ni,nj->nij", D, D))
    _, vec = np.linalg.eigh(S)
    d = vec[:, :, 2].copy()
    d[d[:, 2] < 0] *= -1.0
    fl = np.zeros(len(elem_nodes))
    np.add.at(fl, owner, mask["flag"][idx])
    return d, (fl / counts >= 0.5)


def tet_geometry(X, T):
    J = np.stack([X[T[:, 1]] - X[T[:, 0]], X[T[:, 2]] - X[T[:, 0]], X[T[:, 3]] - X[T[:, 0]]], 1)
    det = np.linalg.det(J)
    neg = det < 0
    T = T.copy()
    T[neg] = T[neg][:, [0, 2, 1, 3]]
    J[neg] = J[neg][:, [1, 0, 2]]
    det = np.abs(det)
    Jinv = np.linalg.inv(J)                                  # grad G = Jinv @ [G1-G0, G2-G0, G3-G0]
    gN = np.zeros((len(T), 4, 3))
    gN[:, 1:, :] = np.transpose(Jinv, (0, 2, 1))
    gN[:, 0, :] = -gN[:, 1:, :].sum(1)
    return T, gN, det / 6.0


def faces(X, T, bed_tol):
    F = np.stack([T[:, [1, 2, 3]], T[:, [0, 2, 3]], T[:, [0, 1, 3]], T[:, [0, 1, 2]]], 1).reshape(-1, 3)
    owner = np.repeat(np.arange(len(T)), 4)
    opp = T.reshape(-1)
    _, inv, cnt = np.unique(np.sort(F, 1), axis=0, return_inverse=True, return_counts=True)
    inv = inv.ravel()
    order = np.argsort(inv, kind="stable")
    si = inv[order]
    dup = np.nonzero(si[:-1] == si[1:])[0]
    adj = np.stack([owner[order[dup]], owner[order[dup + 1]]], 1)
    bnd = np.nonzero(cnt[inv] == 1)[0]
    a, b, c = X[F[bnd, 0]], X[F[bnd, 1]], X[F[bnd, 2]]
    nrm = np.cross(b - a, c - a)
    flip = (nrm * (X[opp[bnd]] - a)).sum(1) > 0
    nrm[flip] *= -1
    area = 0.5 * np.linalg.norm(nrm, axis=1)
    nrm /= np.maximum(2 * area[:, None], 1e-15)
    tri = F[bnd].copy()
    tri[flip] = tri[flip][:, [0, 2, 1]]
    zmin = X[:, 2].min()
    on_bed = X[tri, 2].max(1) <= zmin + bed_tol
    return adj, owner[bnd], tri, nrm, area, on_bed


# ---------------------------------------------------------------- direction field

def _unit(v):
    return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-15)


def proj_band(n, d, sb):
    """Nearest point to n with |n . d| <= sb (a band around the great circle normal to d)."""
    c = (n * d).sum(1)
    p = n - c[:, None] * d
    pn = np.linalg.norm(p, axis=1)
    sel = (np.abs(c) > sb) & (pn > 1e-9)
    out = n.copy()
    out[sel] = math.sqrt(1 - sb * sb) * p[sel] / pn[sel, None] + sb * np.sign(c[sel])[:, None] * d[sel]
    return out


def proj_half(n, f, s):
    """Nearest point to n with n . f >= -s."""
    c = (n * f).sum(1)
    q = n - c[:, None] * f
    qn = np.linalg.norm(q, axis=1)
    sel = (c < -s) & (qn > 1e-9)
    out = n.copy()
    out[sel] = -s * f[sel] + math.sqrt(1 - s * s) * q[sel] / qn[sel, None]
    return out


def direction_field(nt, adj, d, loaded, skin_tet, skin_nrm, beta, overhang, iters, w_fid, w_up, max_tilt=90.0):
    sb, so = math.sin(math.radians(beta)), math.sin(math.radians(overhang))
    st_ = -math.cos(math.radians(max_tilt))          # n . z >= cos(max_tilt)
    zz = np.tile([0.0, 0.0, 1.0], (nt, 1))
    tilt_on = max_tilt < 89.9
    A = sp.coo_matrix((np.ones(2 * len(adj)), (np.r_[adj[:, 0], adj[:, 1]], np.r_[adj[:, 1], adj[:, 0]])),
                      shape=(nt, nt)).tocsr()
    # up to 4 skin faces per tet
    order = np.argsort(skin_tet, kind="stable")
    st, sn = skin_tet[order], skin_nrm[order]
    rank = np.zeros(len(st), dtype=int)
    if len(st):
        starts = np.r_[0, np.nonzero(st[1:] != st[:-1])[0] + 1]
        rank = np.arange(len(st)) - np.repeat(starts, np.diff(np.r_[starts, len(st)]))
    Fk = np.zeros((4, nt, 3))
    Hk = np.zeros((4, nt), dtype=bool)
    Fk[rank, st] = sn
    Hk[rank, st] = True
    constrained = loaded | Hk.any(0)
    up = np.tile([0.0, 0.0, 1.0], (nt, 1))
    n = up.copy()
    for _ in range(iters):
        L = n.copy()
        for _ in range(6):                                   # alternating projections
            L[loaded] = proj_band(L[loaded], d[loaded], sb)
            for k in range(4):
                h = Hk[k]
                if h.any():
                    L[h] = proj_half(L[h], Fk[k][h], so)
            if tilt_on:
                L = proj_half(L, zz, st_)
        tgt = np.where(constrained[:, None], L, up)
        w = np.where(constrained, w_fid, w_up)[:, None]
        n = _unit(w * tgt + A @ n)
    # final hard projection so constrained tets meet their constraints where feasible
    L = n.copy()
    for _ in range(6):
        L[loaded] = proj_band(L[loaded], d[loaded], sb)
        for k in range(4):
            h = Hk[k]
            if h.any():
                L[h] = proj_half(L[h], Fk[k][h], so)
        if tilt_on:
            L = proj_half(L, zz, st_)
    n[constrained] = L[constrained]
    if tilt_on:
        n = proj_half(n, zz, st_)
    return n


# ---------------------------------------------------------------- layer field

def seam_shift(X, T, axis_pt, axis_dir, seam_dir):
    u = _unit(np.asarray(axis_dir, float))
    e0 = _unit(np.asarray(seam_dir, float) - np.dot(seam_dir, u) * u)
    e1 = np.cross(u, e0)
    v = X - axis_pt
    xl, yl = v @ e0, v @ e1
    yt = yl[T]
    cross = (yt.min(1) < 0) & (yt.max(1) >= 0) & (xl[T].mean(1) > 0)
    S = np.zeros(T.shape)
    S[cross] = (yt[cross] >= 0).astype(float)
    return S, int(cross.sum())


def solve_field(X, T, gN, vol, n, S=None, delta=None, w=None):
    """Least squares grad G = n per tet, volume weighted. S marks seam-shifted
    corners; delta None = solve it, a number = fixed."""
    nt, nv = len(T), len(X)
    sw = np.sqrt(vol * (1.0 if w is None else w))
    rows = (np.arange(nt)[:, None, None] * 3 + np.arange(3)[None, None, :]).repeat(4, 1)
    cols = np.broadcast_to(T[:, :, None], (nt, 4, 3))
    vals = gN * sw[:, None, None]
    b = (n * sw[:, None]).ravel()
    free_delta = S is not None and delta is None
    ncol = nv + (1 if free_delta else 0)
    A = sp.coo_matrix((vals.ravel(), (rows.ravel(), cols.ravel())), shape=(3 * nt, ncol)).tocsr()
    if S is not None:
        dcol = (gN * S[:, :, None]).sum(1) * sw[:, None]      # (nt, 3)
        if free_delta:
            A = A + sp.coo_matrix((dcol.ravel(), (np.arange(3 * nt), np.full(3 * nt, nv))), shape=A.shape).tocsr()
        else:
            b = b - dcol.ravel() * delta
    pin = int(np.argmin(X[:, 2]))
    big = math.sqrt((vol * (1.0 if w is None else w)).sum()) * 10.0
    A = sp.vstack([A, sp.coo_matrix(([big], ([0], [pin])), shape=(1, ncol))]).tocsr()
    b = np.r_[b, big * X[pin, 2]]
    sol = spla.spsolve((A.T @ A).tocsc(), A.T @ b)
    if free_delta:
        return sol[:nv], float(sol[nv])
    return sol, (0.0 if delta is None else float(delta))


def tet_values(G, T, S, delta):
    Ge = G[T]
    if S is not None:
        Ge = Ge + S * delta
    return Ge


# ---------------------------------------------------------------- marching tets

EDGES = np.array([[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]])


def iso_surface(Xt, Ge, c):
    """Xt (nt,4,3) corner coords, Ge (nt,4) values. Returns triangles (m,3,3)."""
    above = Ge > c
    cnt = above.sum(1)
    out = []

    def interp(idx, i, j):
        gi, gj = Ge[idx, i], Ge[idx, j]
        t = ((c - gi) / np.where(np.abs(gj - gi) < 1e-15, 1e-15, gj - gi))[:, None]
        return Xt[idx, i] + t * (Xt[idx, j] - Xt[idx, i])

    for k in (1, 3):
        idx = np.nonzero(cnt == k)[0]
        if not len(idx):
            continue
        lone_mask = above[idx] if k == 1 else ~above[idx]
        lone = np.argmax(lone_mask, 1)
        others = np.array([[1, 2, 3], [0, 2, 3], [0, 1, 3], [0, 1, 2]])[lone]
        p = [interp(idx, lone, others[:, m]) for m in range(3)]
        out.append(np.stack(p, 1))
    idx = np.nonzero(cnt == 2)[0]
    if len(idx):
        ab = np.argsort(~above[idx], 1, kind="stable")    # first two = above
        a0, a1, b0, b1 = ab[:, 0], ab[:, 1], ab[:, 2], ab[:, 3]
        q = [interp(idx, a0, b0), interp(idx, a0, b1), interp(idx, a1, b1), interp(idx, a1, b0)]
        out.append(np.stack([q[0], q[1], q[2]], 1))
        out.append(np.stack([q[0], q[2], q[3]], 1))
    return np.concatenate(out) if out else np.zeros((0, 3, 3))


def extract_layers(X, T, Ge, step):
    Xt = X[T]
    lo, hi = Ge.min(), Ge.max()
    levels = np.arange(lo + step / 2, hi, step)
    tris, lid = [], []
    for k, c in enumerate(levels):
        t = iso_surface(Xt, Ge, c)
        tris.append(t)
        lid.append(np.full(len(t), k))
    return levels, np.concatenate(tris), np.concatenate(lid)


# ---------------------------------------------------------------- metrics and preview

def metrics(n_ach, d, loaded, skin_tet, skin_nrm, on_bed, gradmag, layer, overhang, delta, m_turn, levels):
    up = np.array([0.0, 0.0, 1.0])
    ang = lambda g: np.degrees(np.arcsin(np.clip(np.abs((g * d).sum(1)), 0, 1)))
    a_ach, a_pl = ang(n_ach)[loaded], ang(np.broadcast_to(up, d.shape))[loaded]
    tilt = np.degrees(np.arccos(np.clip(n_ach[:, 2], -1, 1)))
    s = math.sin(math.radians(overhang))
    keep = ~on_bed
    viol = lambda g: float(np.mean(((g[skin_tet[keep]] * skin_nrm[keep]).sum(1) < -s))) * 100
    pct = lambda a, q: round(float(np.percentile(a, q)), 1) if len(a) else None
    spacing = layer / np.maximum(gradmag, 1e-9)
    return {
        "layers": int(len(levels)), "layer_mm": layer,
        "seam_step_mm": round(delta, 3), "seam_layers_per_turn": m_turn,
        "loaded_tets": int(loaded.sum()),
        "loaded_angle_load_to_layer_deg_median": pct(a_ach, 50),
        "loaded_angle_load_to_layer_deg_p90": pct(a_ach, 90),
        "planar_angle_load_to_layer_deg_median": pct(a_pl, 50),
        "planar_angle_load_to_layer_deg_p90": pct(a_pl, 90),
        "tilt_from_vertical_deg_median": pct(tilt, 50),
        "tilt_from_vertical_deg_max": pct(tilt, 100),
        "tets_tilted_over_60deg_pct": round(float(np.mean(tilt > 60)) * 100, 1),
        "skin_faces_overhang_violations_pct": round(viol(n_ach), 1),
        "skin_faces_overhang_violations_planar_pct": round(viol(np.broadcast_to(up, n_ach.shape)), 1),
        "layer_spacing_mm_p5": pct(spacing, 5), "layer_spacing_mm_p95": pct(spacing, 95),
    }


def skin_contours(P, g, levels):
    """Iso-lines of per-corner values g on triangles P (m,3,3): segments (k,2,3)."""
    segs = []
    for c in levels:
        s = g > c
        k = s.sum(1)
        idx = np.nonzero((k == 1) | (k == 2))[0]
        if not len(idx):
            continue
        si = s[idx]
        lone = np.where(k[idx] == 1, np.argmax(si, 1), np.argmax(~si, 1))

        def ip(i, j):
            gi, gj = g[idx, i], g[idx, j]
            t = (c - gi) / np.where(gj == gi, 1e-15, gj - gi)
            return P[idx, i] + t[:, None] * (P[idx, j] - P[idx, i])

        segs.append(np.stack([ip(lone, (lone + 1) % 3), ip(lone, (lone + 2) % 3)], 1))
    return np.concatenate(segs) if segs else np.zeros((0, 2, 3))


def preview(cases, path):
    """cases: (X, skin_tri, skin_nrm, skin_G_per_corner, info, title, stripe_mm)."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from mpl_toolkits.mplot3d.art3d import Line3DCollection, Poly3DCollection
    fig = plt.figure(figsize=(9, 4.8 * len(cases)))
    for row, c in enumerate(cases):
        X, tri, nrm, gskin, info, title, stripe = c
        for col, (view, az) in enumerate((("y", 90), ("x", 0))):
            ax = fig.add_subplot(len(cases), 2, 2 * row + col + 1, projection="3d", proj_type="ortho")
            ax.computed_zorder = False
            vdir = np.array([0.0, 1.0, 0.0]) if view == "y" else np.array([1.0, 0.0, 0.0])
            depth = X[tri].mean(1) @ vdir
            front = ((nrm @ vdir) > 0.02) & (depth >= np.median(X @ vdir))   # near half, facing the camera
            P, g = X[tri[front]], gskin[front]
            shade = 0.62 + 0.38 * np.clip(nrm[front] @ _unit(vdir + np.array([0.3, 0.3, 0.6])), 0, 1)
            ax.add_collection3d(Poly3DCollection(P, facecolors=np.outer(shade, [0.95, 0.95, 0.95]),
                                                 edgecolors="none", linewidths=0, zorder=1))
            levels = np.arange(np.floor(g.min() / stripe) * stripe, g.max(), stripe)
            seg = skin_contours(P, g, levels) + 0.15 * vdir
            ax.add_collection3d(Line3DCollection(seg, colors="#b8283a", linewidths=0.7, zorder=2))
            lo, hi = X.min(0), X.max(0)
            mid, r = (lo + hi) / 2, (hi - lo).max() / 2
            ax.set_xlim(mid[0] - r, mid[0] + r)
            ax.set_ylim(mid[1] - r, mid[1] + r)
            ax.set_zlim(mid[2] - r, mid[2] + r)
            ax.set_box_aspect((1, 1, 1))
            ax.view_init(elev=8, azim=az)
            ax.set_axis_off()
            ax.set_title(f"{title}: seen from +{view}", fontsize=11)
        seam_txt = (f"seam: {abs(info['seam_layers_per_turn'])}-start helix" if info["seam_layers_per_turn"]
                    else "no seam")
        fig.text(0.5, 1 - (row + 1) / len(cases) + 0.012,
                 f"Load to layer in the loaded zone: {info['loaded_angle_load_to_layer_deg_median']} deg median "
                 f"(flat layers {info['planar_angle_load_to_layer_deg_median']} deg). {seam_txt}. "
                 f"One line every {stripe:g} mm of build height.",
                 ha="center", fontsize=9, color="#555555")
    fig.suptitle("Layer lines on the part skin", fontsize=12)
    fig.tight_layout(rect=(0, 0.01, 1, 0.97))
    fig.savefig(path, dpi=150)
    plt.close(fig)


def write_obj(path, tris, lid, every):
    with open(path, "w") as f:
        vi = 1
        for k in np.unique(lid)[::every]:
            t = tris[lid == k]
            f.write(f"o layer_{k:04d}\n")
            for p in t.reshape(-1, 3):
                f.write(f"v {p[0]:.4f} {p[1]:.4f} {p[2]:.4f}\n")
            for j in range(len(t)):
                f.write(f"f {vi + 3 * j} {vi + 3 * j + 1} {vi + 3 * j + 2}\n")
            vi += 3 * len(t)


# ---------------------------------------------------------------- main

def run(mesh, mask_path, out, layer=0.4, beta=10.0, overhang=45.0, iters=150, w_fid=4.0, w_up=0.5,
        seam="none", seam_angle=0.0, w_load=20.0, max_tilt=90.0, name=None, quiet=False):
    name = name or os.path.basename(mask_path).replace("_mask.npz", "")
    X, T, skipped, elem_nodes = read_frd_mesh(mesh)
    T, gN, vol = tet_geometry(X, T)
    span = np.ptp(X, 0).max()
    adj, skin_tet, skin_tri, skin_nrm, skin_area, on_bed = faces(X, T, 1e-3 * span)
    mask = load_mask(mask_path)
    d, loaded = element_mask(mask, elem_nodes)

    keep = ~on_bed
    n = direction_field(len(T), adj, d, loaded, skin_tet[keep], skin_nrm[keep],
                        beta, overhang, iters, w_fid, w_up, max_tilt)

    wt = np.where(loaded, w_load, 1.0)
    S, delta, m_turn = None, 0.0, 0
    if seam != "none":
        if seam == "auto":
            lo, hi = X.min(0), X.max(0)
            ax_pt = np.array([(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, 0.0])
            ax_dir = np.array([0.0, 0.0, 1.0])
        else:
            v = [float(t) for t in seam.split(",")]
            ax_pt, ax_dir = np.array(v[:3]), np.array(v[3:6])
        a = math.radians(seam_angle)
        ref = np.array([math.cos(a), math.sin(a), 0.0])
        if abs(np.dot(_unit(ax_dir), ref)) > 0.9:
            ref = np.array([0.0, math.cos(a), math.sin(a)])
        S, ncross = seam_shift(X, T, ax_pt, ax_dir, ref)
        if ncross == 0:
            S = None
        else:
            _, d_free = solve_field(X, T, gN, vol, n, S, None, wt)
            m_turn = int(round(d_free / layer))
            delta = m_turn * layer
            if m_turn == 0:
                S = None
    G, _ = solve_field(X, T, gN, vol, n, S, delta if S is not None else None, wt)
    Ge = tet_values(G, T, S, delta)
    grad = np.einsum("tij,ti->tj", gN, Ge)
    gradmag = np.linalg.norm(grad, axis=1)
    n_ach = grad / np.maximum(gradmag[:, None], 1e-15)

    levels, tris, lid = extract_layers(X, T, Ge, layer)
    info = metrics(n_ach, d, loaded, skin_tet, skin_nrm, on_bed, gradmag, layer, overhang, delta, m_turn, levels)
    info.update({"case": name, "mesh": os.path.basename(mesh), "nodes": int(len(X)), "tets": int(len(T)),
                 "non_tet_elements_skipped": int(skipped), "beta_deg": beta, "overhang_deg": overhang,
                 "seam": seam, "w_load": w_load, "max_tilt_deg": max_tilt})

    os.makedirs(out, exist_ok=True)
    stem = os.path.join(out, f"{name}_layers")
    np.savez_compressed(stem + ".npz", X=X, T=T, G=G, S=(S if S is not None else np.zeros(T.shape)),
                        delta=delta, layer=layer, n_target=n, n_achieved=n_ach, d=d, loaded=loaded,
                        levels=levels, tris=tris.astype(np.float32), tri_layer=lid.astype(np.int32),
                        skin_tri=skin_tri, skin_tet=skin_tet, skin_nrm=skin_nrm, on_bed=on_bed)
    with open(stem + ".json", "w") as f:
        json.dump(info, f, indent=2)
    write_obj(stem + ".obj", tris, lid, 5)

    # skin values for the preview: per skin face corner, G with the seam shift of its tet
    skin_local = np.array([[np.nonzero(T[t] == v)[0][0] for v in tri] for t, tri in zip(skin_tet, skin_tri)])
    gskin = Ge[skin_tet[:, None], skin_local]
    stripe = 2.0
    if m_turn:
        stripe = layer * next((k for k in (5, 4, 6, 3, 8, 2, 10, 1) if m_turn % k == 0), 1)
    case = (X, skin_tri[~on_bed], skin_nrm[~on_bed], gskin[~on_bed], info, name, stripe)
    preview([case], stem + ".png")
    if not quiet:
        print(json.dumps(info, indent=2))
    return case, stripe


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--mesh", required=True, help="FEA results .frd (mesh source)")
    ap.add_argument("--mask", required=True, help="<case>_mask.npz from stage 1")
    ap.add_argument("--out", default="layers")
    ap.add_argument("--layer", type=float, default=0.4, help="layer thickness, mm (default 0.4)")
    ap.add_argument("--beta", type=float, default=10.0, help="max angle between load and layer, deg (default 10)")
    ap.add_argument("--overhang", type=float, default=45.0, help="max overhang from build direction, deg (default 45)")
    ap.add_argument("--iters", type=int, default=150, help="direction field iterations (default 150)")
    ap.add_argument("--seam", default="none",
                    help="none | auto (z axis through the part centre) | px,py,pz,ux,uy,uz")
    ap.add_argument("--seam-angle", type=float, default=0.0, help="seam half-plane angle about the axis, deg")
    ap.add_argument("--max-tilt", type=float, default=90.0, help="machine nozzle tilt limit from vertical, deg (default 90 = off)")
    ap.add_argument("--w-load", type=float, default=20.0, help="weight of loaded tets in the layer field solve (default 20)")
    args = ap.parse_args()
    run(args.mesh, args.mask, args.out, args.layer, args.beta, args.overhang, args.iters,
        seam=args.seam, seam_angle=args.seam_angle, w_load=args.w_load, max_tilt=args.max_tilt)


if __name__ == "__main__":
    main()
