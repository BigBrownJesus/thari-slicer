"""Stage 2a on the test cone: twist without seam, twist with seam, side load.

Writes examples/cone/layers/<case>_layers.* and layers_preview.png comparing
the three. Run from the repository folder, after building the masks (see README):
    python examples/run_cone_layers.py
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'python'))
from thari_layers import preview, run  # noqa: E402

cone = os.path.join(HERE, "cone")
out = os.path.join(cone, "layers")
runs = [
    ("cone_twist", "cone_twist_noseam", "none", "twist, no seam"),
    ("cone_twist", "cone_twist", "auto", "twist, seam"),
    ("cone_side", "cone_side", "none", "side load"),
]
cases = []
for src, name, seam, title in runs:
    case, stripe = run(os.path.join(cone, f"{src}.frd"), os.path.join(cone, "masks", f"{src}_mask.npz"),
                       out, seam=seam, name=name, quiet=True)
    info = case[4]
    print(f"{name}: load to layer {info['loaded_angle_load_to_layer_deg_median']} deg median "
          f"(flat {info['planar_angle_load_to_layer_deg_median']}), "
          f"seam {info['seam_layers_per_turn']} layers/turn, tilt median {info['tilt_from_vertical_deg_median']} deg, "
          f"over 60 deg {info['tets_tilted_over_60deg_pct']}%, overhang violations "
          f"{info['skin_faces_overhang_violations_pct']}% (flat {info['skin_faces_overhang_violations_planar_pct']}%)")
    cases.append(case[:5] + (title, stripe))
preview(cases, os.path.join(out, "layers_preview.png"))
