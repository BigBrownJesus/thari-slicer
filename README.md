# Thari Slicer 1A

Slices FDM parts along their FEA stress field instead of flat layers, so filament runs with the load. Browser app, 5-axis toolpaths, CalculiX `.frd` input.

![Flat slicer against Thari on four load cases: twin print, close-up, CalculiX result](images/thari_vs_flat.gif)

Flat slicer on the left, Thari on the right, one load case at a time: the part printing on the 5-axis twin, a close-up of the beads or layers, then a CalculiX run of both printed parts under the same load. Bead colour is the angle between the bead and the load: blue runs with the load, red runs across it. Same video as [MP4](images/thari_vs_flat.mp4).

Result so far, from CalculiX runs of the printed parts: a hollow cone under twist reaches first failure at 2.05× the load of the flat print, almost all of it from turning the layers. Bead direction alone adds 12% to 13% on a bar and an L-bracket. These are model predictions from published PETG strengths; coupon tests are next.

- Demo with six examples: https://bigbrownjesus.github.io/thari-slicer/
- App without examples, for your own results: [dist/Thari_Slicer_1A.html](dist/Thari_Slicer_1A.html). Download it and open it in Chrome, Edge or Firefox; nothing to install.

## Use

1. Model the part in mm. Run a linear static analysis in PrePoMax or CalculiX with stress output (on by default), one analysis per load case.
2. Open the app and load the `.frd` results file. Load the part STL too if you have it: it is drawn over the FEA mesh to check position and units. Slicing uses the mesh inside the `.frd`.
3. The part slices on load. The Thari / Flat switch in Layers, Toolpath and Twin shows the same part cut by a flat 3-axis slicer, measured the same way. F switches too.

| Tab | Shows |
| --- | --- |
| Prepare | Part coloured by principal stress; STL overlay and alignment check |
| Mask | Bead direction per node: tension, compression, below threshold |
| Layers | Layers with a slider; load-to-layer angle, Thari against flat |
| Toolpath | Beads coloured by angle to the load; bead-to-load angle, Thari against flat |
| Twin | 5-axis playback: bed in Y, gantry in Z, head in X, B tilt, C rotation |

Exports: toolpath points with the angle to the load (`.csv`), 5-axis G-code (experimental), layers (`.obj`), slice report with both slices' metrics (`.json`).

Input: ASCII CalculiX `.frd`, tetrahedral elements (C3D4 or C3D10). Loading and slicing an example takes 3 to 6 s in the browser.

## Comparison

The flat reference is what a 3-axis slicer prints for a solid part: planar 0.4 mm layers, each filled with straight lines at +45° and −45° on alternate layers. Perimeters are left out of both slices.

- Load direction: the main tension direction at each FEA node, or the compression direction where compression dominates.
- Loaded zone: elements above 0.3 × the 95th-percentile stress. All angles are medians over the loaded zone.
- Layer to load: angle between the load and the layer surface. 0° means the load lies in the layer, off the weak joints between layers.
- Bead to load: angle between each bead segment and the load, weighted by bead length. 0° means the bead runs along the load.

| Example | Loaded zone | Layer to load, Thari | Layer to load, flat | Bead to load, Thari | Bead to load, flat | Nozzle tilt, median / 99th percentile |
| --- | --- | --- | --- | --- | --- | --- |
| Bar, pull, 600 N | 100% | 0° | 0° | 0° | 45° | 0° / 6° |
| Bar, side load, 40 N | 47% | 0° | 0° | 3° | 45° | 0° / 4° |
| Bar, twist, 8 N·m | 88% | 22° | 28° | 24° | 60° | 4° / 40° |
| Cone, twist, 2 N·m | 26% | 15.5° | 41.7° | 17° | 58° | 12° / 52° |
| Cone, side load, 50 N | 81% | 10° | 68° | 11° | 75° | 58° / 70° |
| L-bracket, in-plane bend, 50 N | 53% | 0° | 0° | 0.6° | 45° | 0° / 1° |

- Bar, pull and side load. The stress lies in flat layers already, so the layers stay flat and the head stays vertical. The difference is bead direction: along the bar instead of ±45°. A conventional slicer with the infill angle set to 0° matches these two cases. Thari takes the angle from the FEA, which matters where it changes across the part, as on the L-bracket.
- Bar, twist. The load runs as a 45° helix round the bar. On the top and bottom faces it lies in flat layers and the beads turn to it: 4° to 7° away from the edges. On the side faces it crosses every flat layer at 45°. Winding the layers into a helix needs a closed section; the solid bar has none, so its layers stay nearly flat and the side faces stay at 45°.
- Cone, twist. The hollow cone is a closed section, so the layers wind into a 90-start helix: 15.5° against 41.7°. Without the helix the layers reach only 37.4°.
- Cone, side load. The layers align (10° against 68°), but 42% of the part needs more than 60° of nozzle tilt and 13% of its skin overhangs. Printing it upright is the wrong orientation for bending; part orientation search is not in 1A.
- L-bracket. The layers stay flat and the beads curve round the corner.

## Printed-part FEA

The angles above do not give strength. Each example is re-run in CalculiX twice under its original load, with the material oriented as each slicer prints it, and every bead is checked for failure in its own frame.

- Flat slice: every layer a [+45/−45] laminate, homogenised stiffness.
- Thari slice: each element takes the bead direction and layer normal from the slice, in orientation groups binned to 7.5° (258 to 2,666 groups per part).
- In the layer: plane-stress Tsai-Hill on the stresses along and across the bead.
- Across layers: quadratic delamination check on tension and shear across the layer. Compression pressing the layers together does not open them and is left out.
- First failure: the load at which the worst 1% of bead length reaches the limit. The ratio is that load for Thari over that load for flat.

| Example | First failure, Thari / flat | Fails first, flat | Fails first, Thari | Interlayer shear strength 0.7× / 1.4× |
| --- | --- | --- | --- | --- |
| Cone, twist | 2.05× | across layers | in the layer | 2.49× / 1.46× |
| Cone, side load | 2.03× | across layers | half in, half across | 1.76× / 2.00× |
| Bar, pull | 1.13× | in the layer | in the layer | 1.13× / 1.13× |
| Bar, side load | 1.12× | in the layer | in the layer | 1.12× / 1.12× |
| L-bracket | 1.13× | in the layer | in the layer | 1.13× / 1.13× |
| Bar, twist | 1.00× | across layers | across layers | 1.00× / 1.04× |

- Both cone cases double first-failure load. The flat print fails across its layers; Thari's helical or tilted layers move the failure into the layer.
- Bead direction alone is worth 12% to 13%: bar pull, bar side load, L-bracket. Printed PETG coupons give the same size of effect: 55.2 MPa at 0° raster against 48.6 MPa at 45° (Popa et al. 2025).
- The solid bar under twist gains nothing: its side faces carry the twist across flat layers in both slices.
- The cone under side load gains 2× but needs 70° of nozzle tilt at the 99th percentile and has 13% of its skin in overhang; as sliced, it is not a printable part.

Material, printed PETG:

| Value | MPa | Source |
| --- | --- | --- |
| Tension along the bead | 55.2 | Popa et al. 2025, 0° raster |
| Tension across beads, in the layer | 48.9 | Popa et al. 2025, 90° raster |
| Shear in the layer | 28.2 | Popa et al. 2025 |
| Tension across layers | 23.8 | Amza et al. 2021 ratio of vertical to horizontal builds, 15.3 / 31.3, applied to Popa's 45° value, 48.6 |
| Shear across layers | 23.8 | Assumed equal to tension across layers |
| Compression in the layer | as tension | Assumed; no data for printed PETG found |
| Moduli along, across, between layers | 1700, 1650, 1600 | Near Amza et al. 2021: 1648 in plane, 1601 across layers |

Printed PETG is nearly equally stiff in every direction, so both runs give almost the same stress field, and the ratios come from how that stress meets the joints between beads and layers. These are model predictions from handbook strengths, not tests. The tension-first rule assumes compression across layers is harmless, which printed PETG supports (Mercado-Colmenero et al. 2020: compressive yield 22.5 MPa for specimens built in Z, against 19.6 and 14.0 MPa built in X and Y); coupon tests set the real ratios.

![Hollow cone: layer lines and failure index, flat slicer against Thari](images/cone_compare.png)

![Bar: top-layer beads and failure index, flat slicer against Thari](images/bar_compare.png)

Sources: [Popa, Galatanu, Marsavina 2025, doi 10.3221/IGF-ESIS.73.11](https://www.fracturae.com/index.php/fis/article/view/5416) · [Amza et al. 2021, doi 10.3390/polym13040562](https://pmc.ncbi.nlm.nih.gov/articles/PMC7918060) · [Mercado-Colmenero et al. 2020, doi 10.3390/polym12102202](https://pmc.ncbi.nlm.nih.gov/articles/PMC7600181)

![Twin playback on the twist cone](images/twin_cone.jpg)

## Method

1. Vector mask. The stress tensor at every FEA node is decomposed. The bead direction is the main tension direction, since FDM parts fail by layers separating under tension; nodes dominated by compression follow the compression direction. Nodes above 0.3 × the 95th-percentile stress are flagged as loaded.
2. Layer direction field. Per tetrahedron, the layer normal is projected onto a feasible set: within 10° of perpendicular to the bead direction in loaded elements, within the 45° overhang limit on the skin, within an optional nozzle tilt limit. Projection alternates with smoothing over face neighbours.
3. Layer field. A scalar field is solved by least squares so its gradient follows the layer normals. Its level surfaces are the layers.
4. Helical seam. A single-valued field cannot wind a helix round a hole, so under twist the layers would fall back to near flat. The field may step by a whole number of layers across a half-plane through the vertical axis, which gives multi-start helical layers. The step is solved. The seam is kept where the layers wind three or more layers per turn, and only if the vertical axis through the part's centre is inside material for less than a quarter of the part's height.
5. Bead paths. On each layer surface a second field is solved whose level lines run along the bead direction; lines one bead width apart are the beads.
6. Flat reference. The same part is cut into planar layers with ±45° lines and measured with the same angles.
7. Twin. Each waypoint carries a nozzle axis; B and C follow from it, and the head pivot sits a set distance up that axis.

Method after [S3-Slicer](https://guoxinfang.github.io/S3_Slicer) (Zhang, Fang et al., SIGGRAPH Asia 2022) and [Reinforced FDM](https://guoxinfang.github.io/ReinforcedFDM) (Fang, Zhang et al., SIGGRAPH Asia 2020). The tension-first direction rule, the helical seam and the per-layer bead field are Thari's own. No code from either project is used.

## Checks

- JavaScript app against the Python reference (`python/`) on the cone, mask and layers: layer field equal to 2e-7 mm at every node; mask, loaded zone, seam step, layer count and every layer metric identical. Bead paths are in the app only.
- Bead volume. The flat reference fills the part at 0.4 × 0.45 mm per bead, so its bead length is a volume check. Thari against flat: bar pull 269 m against 267 m, bar side 265 against 267, cone twist 219 against 221, L-bracket 56.6 against 57.8. Bar twist 237 against 267 and cone side 206 against 221, where the curved layers run up to 0.5 and 0.7 mm thick; the G-code extrudes for the local thickness.
- Browser: all six examples in both slices, every tab, `.frd` and STL upload, STL misalignment warning, playback, exports, phone width, no page errors. Without WebGL the app still slices and reports; only the 3D view is replaced by a notice.
- Printed-part FEA: the element order of every re-run `.inp` is checked against the `.frd` before materials are assigned. The bead-direction gain matches the published 0° against 45° coupon ratio (1.13 against 1.14).

## Limits of 1A

- No FEA inside the app; results come from PrePoMax, CalculiX or another tool writing CalculiX `.frd`. The printed-part check runs from the command line (`app/tools/fea_printed.mjs`), not in the app.
- One load case per slice; combining cases (hover, turn, landing) is not implemented.
- No part orientation search, no head collision check, no perimeters.
- The helical seam winds round a vertical axis only.
- Beads run across the load along the helical seam and where the bead field changes sign: the thin red lines on the twist cone.
- The nozzle tilt limit is off by default; set it for the machine.
- G-code export is experimental: X Y Z of the head pivot with B and C. Check it against the machine's kinematics before printing.

## Repository

| Path | Content |
| --- | --- |
| `dist/Thari_Slicer_1A.html` | The app, no examples inside (0.6 MB) |
| `LICENSE` | All rights reserved |
| `docs/` | The demo site served by GitHub Pages: `index.html` and the six examples in `examples.pack`. GitHub's file view shows `index.html` as source only; open the Pages link above. |
| `app/` | App source: `src/core.js` (pipeline and flat reference), `src/app.js` (interface, twin), build, tests, image tools |
| `python/` | Python reference for the mask and layers: `thari_mask.py`, `thari_layers.py` |
| `examples/` | Test parts: generator scripts, STL, CalculiX `.inp` and `.frd` results; `fea_printed/` holds the printed-part FEA results |
| `images/` | README images |

Build the app (Node 18+):

```
cd app
npm install
npm run examples
npm run build
```

Tests, from `app/`:

- `node test/compare_run.mjs <file.frd>`: Thari and the flat reference on one result, as JSON.
- `node test/node_run.mjs <file.frd> <auto|none>`: the Thari pipeline in Node with every metric.
- `node test/browser.cjs ../docs/index.html <out_dir> [file.frd]`: the built demo in a headless browser (needs Playwright).

Printed-part FEA, from `app/` (`ccx` on PATH), once per example:

```
node tools/fea_printed.mjs ../examples/cone/cone_twist.inp ../examples/cone/cone_twist.frd ../examples/fea_printed
```

Images, from `app/` (needs Playwright, Pillow and ffmpeg; the FEA results above first):

```
node tools/render_story.cjs ../docs ../examples/fea_printed <frames_dir> tools/story.json
python tools/compose_story.py <frames_dir> ../examples/fea_printed ../images/thari_vs_flat.gif ../images/thari_vs_flat.mp4
node tools/render_figs.cjs ../docs ../examples/fea_printed <panels_dir> tools/figs.json
python tools/compose_figs.py <panels_dir> ../examples/fea_printed <panels_dir>/metrics.json ../images
node tools/screens.cjs ../docs ../images
```

Python reference (`pip install -r python/requirements.txt`):

```
python python/thari_mask.py examples/cone/cone_twist.frd examples/cone/cone_side.frd --out examples/cone/masks
python examples/run_cone_layers.py
```

Regenerate the example FEA (`pip install gmsh meshio`, `ccx` on PATH): `python examples/make_test_cone.py --out examples/cone`, `python examples/make_test_bracket.py --out examples/bracket`, `python examples/make_test_bar.py --out examples/bar`.

## Author

Rishi Nanthagopal. All rights reserved; no licence is granted for reuse at this stage.
