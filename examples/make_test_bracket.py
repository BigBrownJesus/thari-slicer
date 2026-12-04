"""Stand-in L-bracket lying flat, loaded in its own plane, run in CalculiX.

A second test part that is not a cone and not axisymmetric. The bracket lies on
the bed (z = 0 to 6 mm). Arm A runs along x, arm B along y, with a filleted
inside corner. The free end of arm A is fixed; a rigid cap on the end of arm B
takes a force along -x, bending the bracket about its corner. The stress lies
in the layer plane and curves round the corner, so flat layers stay best and
the gain is in the bead direction.

Units: mm, N, MPa.  Usage:  python make_test_bracket.py --out bracket
"""
import argparse
import os
import shutil
import subprocess

import gmsh
import meshio
import numpy as np


def build(out, size, t, w, la, lb, r):
    gmsh.initialize()
    gmsh.option.setNumber("General.Terminal", 0)
    gmsh.model.add("bracket")
    occ = gmsh.model.occ
    a = occ.addBox(0, 0, 0, la, w, t)
    b = occ.addBox(la - w, 0, 0, w, lb, t)
    vol, _ = occ.fuse([(3, a)], [(3, b)])
    occ.synchronize()
    e = gmsh.model.getEntitiesInBoundingBox(la - w - 0.01, w - 0.01, -0.01, la - w + 0.01, w + 0.01, t + 0.01, 1)
    if e:
        occ.fillet([vol[0][1]], [e[0][1]], [r])
        occ.synchronize()
    gmsh.option.setNumber("Mesh.MeshSizeMax", size)
    gmsh.option.setNumber("Mesh.MeshSizeMin", size * 0.4)
    gmsh.model.mesh.generate(3)
    gmsh.write(os.path.join(out, "bracket.stl"))
    gmsh.model.mesh.setOrder(2)
    msh = os.path.join(out, "bracket.msh")
    gmsh.write(msh)
    gmsh.finalize()
    m = meshio.read(msh)
    tets = np.vstack([c.data for c in m.cells if c.type == "tetra10"])
    used = np.unique(tets)
    remap = -np.ones(len(m.points), dtype=int)
    remap[used] = np.arange(len(used))
    os.remove(msh)
    return m.points[used], remap[tets]


def write_inp(path, pts, tets, la, lb, force):
    n = len(pts)
    ids = np.arange(1, n + 1)
    fixed = ids[pts[:, 0] < 1e-6]
    tip = ids[pts[:, 1] > lb - 1e-6]
    ref, rot = n + 1, n + 2
    c = pts[tip - 1].mean(0)

    def nset(name, members):
        rows = [", ".join(str(v) for v in members[i:i + 16]) for i in range(0, len(members), 16)]
        return f"*NSET, NSET={name}\n" + "\n".join(rows) + "\n"

    with open(path, "w") as f:
        f.write("** Stand-in L-bracket, in-plane bend. Units mm, N, MPa.\n*NODE\n")
        for i, p in zip(ids, pts):
            f.write(f"{i}, {p[0]:.6f}, {p[1]:.6f}, {p[2]:.6f}\n")
        f.write(f"{ref}, {c[0]:.6f}, {c[1]:.6f}, {c[2]:.6f}\n{rot}, {c[0]:.6f}, {c[1]:.6f}, {c[2]:.6f}\n")
        f.write("*ELEMENT, TYPE=C3D10, ELSET=EALL\n")
        for e, t in enumerate(tets, start=1):
            f.write(f"{e}, " + ", ".join(str(v + 1) for v in t) + "\n")
        f.write(nset("NFIX", fixed) + nset("NTIP", tip))
        f.write("*MATERIAL, NAME=PETG\n*ELASTIC\n2100.0, 0.35\n*SOLID SECTION, ELSET=EALL, MATERIAL=PETG\n")
        f.write(f"*RIGID BODY, NSET=NTIP, REF NODE={ref}, ROT NODE={rot}\n")
        f.write(f"*BOUNDARY\nNFIX, 1, 3\n*STEP\n*STATIC\n*CLOAD\n{ref}, 1, {-force:.4f}\n")
        f.write("*NODE FILE\nU\n*EL FILE\nS\n*END STEP\n")
    return len(fixed), len(tip)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="bracket")
    ap.add_argument("--size", type=float, default=2.0, help="max element size, mm")
    ap.add_argument("--force", type=float, default=50.0, help="force on arm B tip along -x, N")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    t, w, la, lb, r = 6.0, 15.0, 70.0, 60.0, 6.0
    pts, tets = build(args.out, args.size, t, w, la, lb, r)
    print(f"mesh: {len(pts)} nodes, {len(tets)} C3D10 elements")
    inp = os.path.join(args.out, "bracket_bend.inp")
    nf, nt = write_inp(inp, pts, tets, la, lb, args.force)
    print(f"{inp}: {nf} fixed nodes, {nt} nodes in rigid tip cap")
    ccx = shutil.which("ccx") or shutil.which("ccx.exe")
    if not ccx:
        print("ccx not on PATH: run the .inp in PrePoMax or CalculiX")
        return
    r_ = subprocess.run([ccx, "-i", "bracket_bend"], cwd=args.out, capture_output=True, text=True)
    ok = os.path.exists(os.path.join(args.out, "bracket_bend.frd")) and "Job finished" in r_.stdout
    print("ccx bracket_bend:", "done" if ok else "FAILED")
    if not ok:
        print(r_.stdout[-2000:])
    for ext in (".dat", ".sta", ".cvg", ".12d"):
        p = os.path.join(args.out, "bracket_bend" + ext)
        if os.path.exists(p):
            os.remove(p)
    if os.path.exists(os.path.join(args.out, "spooles.out")):
        os.remove(os.path.join(args.out, "spooles.out"))


if __name__ == "__main__":
    main()
