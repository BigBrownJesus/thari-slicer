"""Coupon L-bracket for the physical test, loaded through two pins, run in CalculiX.

Same arms as make_test_bracket.py (70 x 60 mm, 15 mm wide, 6 mm thick, R6 inside
fillet), with a pin hole near the end of each arm. The two pins are pulled apart
along the line joining them, so there is no clamp: the bending moment is zero at
the holes and largest at the inside corner. Hole A is held (rotation about the
pin left to the rigid cap, which carries no moment because the load line passes
through both pin centres); hole B takes the force along the A to B line.
Arm A carries a tail beyond hole A for the engraved label; the tail is outside
the load path, so the label does not change the result.

Units: mm, N, MPa.  Usage:  python make_test_bracket_pin.py --out bracket_pin
"""
import argparse
import os
import shutil
import subprocess

import gmsh
import meshio
import numpy as np

T, W, LA, LB, R = 6.0, 15.0, 70.0, 60.0, 6.0
D, E = 6.5, 10.0  # hole diameter, hole centre from the end of the 70 mm arm
TAIL = 50.0  # label tail on arm A beyond hole A (arm A 120 mm overall)
HA = np.array([E, W / 2])            # hole in arm A (along x)
HB = np.array([LA - W / 2, LB - E])  # hole in arm B (along y)


def build(out, size):
    gmsh.initialize()
    gmsh.option.setNumber("General.Terminal", 0)
    gmsh.model.add("bracket_pin")
    occ = gmsh.model.occ
    a = occ.addBox(-TAIL, 0, 0, LA + TAIL, W, T)
    b = occ.addBox(LA - W, 0, 0, W, LB, T)
    vol, _ = occ.fuse([(3, a)], [(3, b)])
    occ.synchronize()
    e = gmsh.model.getEntitiesInBoundingBox(LA - W - 0.01, W - 0.01, -0.01, LA - W + 0.01, W + 0.01, T + 0.01, 1)
    occ.fillet([vol[0][1]], [e[0][1]], [R])
    occ.synchronize()
    ca = occ.addCylinder(HA[0], HA[1], -1, 0, 0, T + 2, D / 2)
    cb = occ.addCylinder(HB[0], HB[1], -1, 0, 0, T + 2, D / 2)
    vols = gmsh.model.getEntities(3)
    occ.cut(vols, [(3, ca), (3, cb)])
    occ.synchronize()
    gmsh.option.setNumber("Mesh.MeshSizeMax", size)
    gmsh.option.setNumber("Mesh.MeshSizeMin", size * 0.4)
    gmsh.option.setNumber("Mesh.MeshSizeFromCurvature", 12)
    gmsh.model.mesh.generate(3)
    gmsh.write(os.path.join(out, "bracket_pin.stl"))
    occ_step = os.path.join(out, "bracket_pin.step")
    gmsh.write(occ_step)
    gmsh.model.mesh.setOrder(2)
    msh = os.path.join(out, "bracket_pin.msh")
    gmsh.write(msh)
    gmsh.finalize()
    m = meshio.read(msh)
    tets = np.vstack([c.data for c in m.cells if c.type == "tetra10"])
    used = np.unique(tets)
    remap = -np.ones(len(m.points), dtype=int)
    remap[used] = np.arange(len(used))
    os.remove(msh)
    return m.points[used], remap[tets]


def write_inp(path, pts, tets, force):
    n = len(pts)
    ids = np.arange(1, n + 1)
    da = np.hypot(pts[:, 0] - HA[0], pts[:, 1] - HA[1])
    db = np.hypot(pts[:, 0] - HB[0], pts[:, 1] - HB[1])
    na = ids[np.abs(da - D / 2) < 1e-3]
    nb = ids[np.abs(db - D / 2) < 1e-3]
    u = (HB - HA) / np.linalg.norm(HB - HA)
    ra, rra, rb, rrb = n + 1, n + 2, n + 3, n + 4

    def nset(name, members):
        rows = [", ".join(str(v) for v in members[i:i + 16]) for i in range(0, len(members), 16)]
        return f"*NSET, NSET={name}\n" + "\n".join(rows) + "\n"

    with open(path, "w") as f:
        f.write("** Coupon L-bracket, two-pin pull. Units mm, N, MPa.\n*NODE\n")
        for i, p in zip(ids, pts):
            f.write(f"{i}, {p[0]:.6f}, {p[1]:.6f}, {p[2]:.6f}\n")
        for k, h in ((ra, HA), (rra, HA), (rb, HB), (rrb, HB)):
            f.write(f"{k}, {h[0]:.6f}, {h[1]:.6f}, {T / 2:.6f}\n")
        f.write("*ELEMENT, TYPE=C3D10, ELSET=EALL\n")
        for e, t in enumerate(tets, start=1):
            f.write(f"{e}, " + ", ".join(str(v + 1) for v in t) + "\n")
        f.write(nset("NPINA", na) + nset("NPINB", nb))
        f.write("*MATERIAL, NAME=PETG\n*ELASTIC\n2100.0, 0.35\n*SOLID SECTION, ELSET=EALL, MATERIAL=PETG\n")
        f.write(f"*RIGID BODY, NSET=NPINA, REF NODE={ra}, ROT NODE={rra}\n")
        f.write(f"*RIGID BODY, NSET=NPINB, REF NODE={rb}, ROT NODE={rrb}\n")
        f.write(f"*BOUNDARY\n{ra}, 1, 3\n{rra}, 1, 3\n{rrb}, 1, 2\n")
        f.write(f"*STEP\n*STATIC\n*CLOAD\n{rb}, 1, {force * u[0]:.4f}\n{rb}, 2, {force * u[1]:.4f}\n")
        f.write("*NODE FILE\nU\n*EL FILE\nS\n*END STEP\n")
    return len(na), len(nb)


def main():
    global R, D
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="bracket_pin")
    ap.add_argument("--size", type=float, default=2.0, help="max element size, mm")
    ap.add_argument("--force", type=float, default=100.0, help="pull between the pins, N")
    ap.add_argument("--hole", type=float, default=D, help="pin hole diameter, mm")
    ap.add_argument("--radius", type=float, default=R, help="inside fillet radius, mm")
    args = ap.parse_args()
    R = args.radius
    D = args.hole
    os.makedirs(args.out, exist_ok=True)
    pts, tets = build(args.out, args.size)
    print(f"mesh: {len(pts)} nodes, {len(tets)} C3D10 elements")
    inp = os.path.join(args.out, "bracket_pin.inp")
    na, nb = write_inp(inp, pts, tets, args.force)
    print(f"{inp}: {na} nodes on pin A, {nb} on pin B, pin centres {np.linalg.norm(HB - HA):.2f} mm apart")
    ccx = shutil.which("ccx") or shutil.which("ccx.exe")
    if not ccx:
        print("ccx not on PATH: run the .inp in PrePoMax or CalculiX")
        return
    r_ = subprocess.run([ccx, "-i", "bracket_pin"], cwd=args.out, capture_output=True, text=True)
    ok = os.path.exists(os.path.join(args.out, "bracket_pin.frd")) and "Job finished" in r_.stdout
    print("ccx bracket_pin:", "done" if ok else "FAILED")
    if not ok:
        print(r_.stdout[-2000:])
    for ext in (".dat", ".sta", ".cvg", ".12d"):
        p = os.path.join(args.out, "bracket_pin" + ext)
        if os.path.exists(p):
            os.remove(p)
    if os.path.exists(os.path.join(args.out, "spooles.out")):
        os.remove(os.path.join(args.out, "spooles.out"))


if __name__ == "__main__":
    main()
