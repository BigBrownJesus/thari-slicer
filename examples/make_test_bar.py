"""Square bar lying on the bed, three load cases in CalculiX: axial, side, twist.

Bar 120 x 20 x 20 mm along x, bottom face on the bed (z = 0). The x = 0 end is
fixed; a rigid cap on the x = 120 end takes the load:
    axial  600 N along +x (tension)
    side    40 N along +y (bending about z)
    twist  8 N.m about x

Units: mm, N, MPa.  Usage:  python make_test_bar.py --out bar
"""
import argparse
import os
import shutil
import subprocess

import gmsh
import meshio
import numpy as np

L, W, H = 120.0, 20.0, 20.0
CASES = {"axial": ("ref", 1, 600.0), "side": ("ref", 2, 40.0), "twist": ("rot", 1, 8000.0)}


def build(out, size):
    gmsh.initialize()
    gmsh.option.setNumber("General.Terminal", 0)
    gmsh.model.add("bar")
    gmsh.model.occ.addBox(0, -W / 2, 0, L, W, H)
    gmsh.model.occ.synchronize()
    gmsh.option.setNumber("Mesh.MeshSizeMax", size)
    gmsh.option.setNumber("Mesh.MeshSizeMin", size * 0.5)
    gmsh.model.mesh.generate(3)
    gmsh.write(os.path.join(out, "bar.stl"))
    gmsh.model.mesh.setOrder(2)
    msh = os.path.join(out, "bar.msh")
    gmsh.write(msh)
    gmsh.finalize()
    m = meshio.read(msh)
    tets = np.vstack([c.data for c in m.cells if c.type == "tetra10"])
    used = np.unique(tets)
    remap = -np.ones(len(m.points), dtype=int)
    remap[used] = np.arange(len(used))
    os.remove(msh)
    return m.points[used], remap[tets]


def write_inp(path, pts, tets, case):
    n = len(pts)
    ids = np.arange(1, n + 1)
    fixed = ids[pts[:, 0] < 1e-6]
    cap = ids[pts[:, 0] > L - 1e-6]
    ref, rot = n + 1, n + 2
    node, dof, val = CASES[case]

    def nset(name, members):
        rows = [", ".join(str(v) for v in members[i:i + 16]) for i in range(0, len(members), 16)]
        return f"*NSET, NSET={name}\n" + "\n".join(rows) + "\n"

    with open(path, "w") as f:
        f.write(f"** Square bar, load case {case}. Units mm, N, MPa.\n*NODE\n")
        for i, p in zip(ids, pts):
            f.write(f"{i}, {p[0]:.6f}, {p[1]:.6f}, {p[2]:.6f}\n")
        f.write(f"{ref}, {L:.6f}, 0.0, {H / 2:.6f}\n{rot}, {L:.6f}, 0.0, {H / 2:.6f}\n")
        f.write("*ELEMENT, TYPE=C3D10, ELSET=EALL\n")
        for e, t in enumerate(tets, start=1):
            f.write(f"{e}, " + ", ".join(str(v + 1) for v in t) + "\n")
        f.write(nset("NFIX", fixed) + nset("NCAP", cap))
        f.write("*MATERIAL, NAME=PETG\n*ELASTIC\n2100.0, 0.35\n*SOLID SECTION, ELSET=EALL, MATERIAL=PETG\n")
        f.write(f"*RIGID BODY, NSET=NCAP, REF NODE={ref}, ROT NODE={rot}\n")
        f.write(f"*BOUNDARY\nNFIX, 1, 3\n*STEP\n*STATIC\n*CLOAD\n{ref if node == 'ref' else rot}, {dof}, {val:.4f}\n")
        f.write("*NODE FILE\nU\n*EL FILE\nS\n*END STEP\n")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="bar")
    ap.add_argument("--size", type=float, default=2.5, help="max element size, mm")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    pts, tets = build(args.out, args.size)
    print(f"mesh: {len(pts)} nodes, {len(tets)} C3D10 elements")
    ccx = shutil.which("ccx") or shutil.which("ccx.exe")
    for case in CASES:
        job = f"bar_{case}"
        write_inp(os.path.join(args.out, job + ".inp"), pts, tets, case)
        if not ccx:
            continue
        r = subprocess.run([ccx, "-i", job], cwd=args.out, capture_output=True, text=True)
        ok = os.path.exists(os.path.join(args.out, job + ".frd")) and "Job finished" in r.stdout
        print(f"ccx {job}:", "done" if ok else "FAILED")
        if not ok:
            print(r.stdout[-2000:])
        for ext in (".dat", ".sta", ".cvg", ".12d"):
            p = os.path.join(args.out, job + ext)
            if os.path.exists(p):
                os.remove(p)
    if os.path.exists(os.path.join(args.out, "spooles.out")):
        os.remove(os.path.join(args.out, "spooles.out"))
    if not ccx:
        print("ccx not on PATH: run the .inp files in PrePoMax or CalculiX")


if __name__ == "__main__":
    main()
