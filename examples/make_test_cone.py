"""Stand-in rounded-cone hull with two CalculiX load cases: twist and side load.

Builds the hull in gmsh (OpenCASCADE), meshes it with C3D10 tetrahedra, writes
cone.stl plus cone_twist.inp and cone_side.inp, and runs ccx on both when ccx is
on PATH. The .frd files it produces are the same kind PrePoMax produces.

Units: mm, N, MPa. Axis: z up, base ring on z = 0, base fixed.
Load fixture: the rounded tip cap is a rigid body; the load goes on its
reference node (side load, Fx) or rotation node (twist, Mz).

Usage:
    python make_test_cone.py --out cone
"""
import argparse
import math
import os
import shutil
import subprocess

import gmsh
import meshio
import numpy as np


def build_mesh(R, H, rho, wall, size, out_dir):
    """Hollow cone, sharp-apex height H, base radius R, tip rounded with radius rho."""
    a = math.atan(R / H)
    zc = H - rho / math.sin(a)          # tip sphere centre
    zt = zc + rho * math.sin(a)         # outer cone/sphere tangent height
    rt = rho * math.cos(a)
    Ri = R - wall / math.cos(a)         # inner surface offset by the wall thickness
    rhoi = rho - wall
    zti = zc + rhoi * math.sin(a)
    rti = rhoi * math.cos(a)
    eps = 1.0                           # inner tool runs through the base so it stays open

    gmsh.initialize()
    gmsh.option.setNumber("General.Terminal", 0)
    gmsh.model.add("cone")
    occ = gmsh.model.occ
    outer, _ = occ.fuse([(3, occ.addCone(0, 0, 0, 0, 0, zt, R, rt))],
                        [(3, occ.addSphere(0, 0, zc, rho))])
    inner, _ = occ.fuse([(3, occ.addCone(0, 0, -eps, 0, 0, zti + eps, Ri + eps * math.tan(a), rti))],
                        [(3, occ.addSphere(0, 0, zc, rhoi))])
    occ.cut(outer, inner)
    occ.synchronize()

    gmsh.option.setNumber("Mesh.MeshSizeMax", size)
    gmsh.option.setNumber("Mesh.MeshSizeMin", size * 0.4)
    gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 24)
    gmsh.model.mesh.generate(3)
    gmsh.write(os.path.join(out_dir, "cone.stl"))
    gmsh.model.mesh.setOrder(2)
    msh = os.path.join(out_dir, "cone.msh")
    gmsh.write(msh)
    gmsh.finalize()

    m = meshio.read(msh)                # meshio reorders gmsh tet10 nodes to VTK order = Abaqus C3D10 order
    tets = np.vstack([c.data for c in m.cells if c.type == "tetra10"])
    used = np.unique(tets)
    remap = -np.ones(len(m.points), dtype=int)
    remap[used] = np.arange(len(used))
    os.remove(msh)
    return m.points[used], remap[tets], zt, zc + rho


def write_inp(path, pts, tets, zt, ztop, case, load):
    n = len(pts)
    ids = np.arange(1, n + 1)
    base = ids[pts[:, 2] < 1e-6]
    tip = ids[pts[:, 2] >= zt - 1e-6]
    ref, rot = n + 1, n + 2

    def nset(name, members):
        rows = [", ".join(str(v) for v in members[i:i + 16]) for i in range(0, len(members), 16)]
        return f"*NSET, NSET={name}\n" + "\n".join(rows) + "\n"

    with open(path, "w") as f:
        f.write(f"** Stand-in rounded cone, load case: {case}. Units mm, N, MPa.\n*NODE\n")
        for i, p in zip(ids, pts):
            f.write(f"{i}, {p[0]:.6f}, {p[1]:.6f}, {p[2]:.6f}\n")
        f.write(f"{ref}, 0.0, 0.0, {zt:.6f}\n{rot}, 0.0, 0.0, {zt:.6f}\n")
        f.write("*ELEMENT, TYPE=C3D10, ELSET=EALL\n")
        for e, t in enumerate(tets, start=1):
            f.write(f"{e}, " + ", ".join(str(v + 1) for v in t) + "\n")
        f.write(nset("NBASE", base) + nset("NTIP", tip))
        f.write("*MATERIAL, NAME=PETG\n*ELASTIC\n2100.0, 0.35\n")
        f.write("*SOLID SECTION, ELSET=EALL, MATERIAL=PETG\n")
        f.write(f"*RIGID BODY, NSET=NTIP, REF NODE={ref}, ROT NODE={rot}\n")
        f.write("*BOUNDARY\nNBASE, 1, 3\n*STEP\n*STATIC\n*CLOAD\n")
        if case == "twist":
            f.write(f"{rot}, 3, {load:.4f}\n")      # moment about z, N.mm
        else:
            f.write(f"{ref}, 1, {load:.4f}\n")      # lateral force along +x, N
        f.write("*NODE FILE\nU\n*EL FILE\nS\n*END STEP\n")
    return len(base), len(tip)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="cone", help="output folder")
    ap.add_argument("--R", type=float, default=40.0, help="base radius, mm")
    ap.add_argument("--H", type=float, default=110.0, help="sharp-apex height before rounding, mm")
    ap.add_argument("--rho", type=float, default=10.0, help="tip rounding radius, mm")
    ap.add_argument("--wall", type=float, default=3.0, help="wall thickness, mm")
    ap.add_argument("--size", type=float, default=2.5, help="max element size, mm")
    ap.add_argument("--torque", type=float, default=2000.0, help="twist case moment about z, N.mm")
    ap.add_argument("--force", type=float, default=50.0, help="side case force along +x, N")
    args = ap.parse_args()

    os.makedirs(args.out, exist_ok=True)
    pts, tets, zt, ztop = build_mesh(args.R, args.H, args.rho, args.wall, args.size, args.out)
    print(f"mesh: {len(pts)} nodes, {len(tets)} C3D10 elements, height {ztop:.1f} mm")
    for case, load in (("twist", args.torque), ("side", args.force)):
        inp = os.path.join(args.out, f"cone_{case}.inp")
        nb, nt = write_inp(inp, pts, tets, zt, ztop, case, load)
        print(f"{inp}: {nb} fixed base nodes, {nt} nodes in rigid tip fixture")

    ccx = shutil.which("ccx") or shutil.which("ccx.exe")
    if not ccx:
        print("ccx not on PATH: run the .inp files in PrePoMax or CalculiX to get the .frd files")
        return
    for case in ("twist", "side"):
        job = f"cone_{case}"
        r = subprocess.run([ccx, "-i", job], cwd=args.out, capture_output=True, text=True)
        ok = os.path.exists(os.path.join(args.out, job + ".frd")) and "Job finished" in r.stdout
        print(f"ccx {job}: {'done' if ok else 'FAILED'}")
        if not ok:
            print(r.stdout[-2000:])
        for ext in (".dat", ".sta", ".cvg", ".12d"):
            p = os.path.join(args.out, job + ext)
            if os.path.exists(p) and ext != ".dat":
                os.remove(p)


if __name__ == "__main__":
    main()
