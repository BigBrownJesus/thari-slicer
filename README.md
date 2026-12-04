# Thari Slicer 1A

Slices FDM parts along their FEA stress field instead of flat layers, so filament runs with the load, not across the layer joints.

Thari (தறி) is the Tamil handloom. Thari Slicer treats the printer as a loom: it reads an FEA stress result, builds a vector mask of the direction each bead should run, bends the print layers so the load stays inside them, generates bead paths along the mask, and plays the print back on a 5-axis head. It runs in the browser: one HTML file, no install, no FEA software needed to view a result.

![Curved layers on the twist cone: a 90-start helix, load-to-layer 15.5 deg against 41.7 deg for flat layers](images/layers_twist.png)

**Try it:** [live demo with three examples](https://bigbrownjesus.github.io/thari-slicer/) · [download the app](dist/Thari_Slicer_1A.html) and open your own `.frd`

## Why

FDM parts are weakest across the joints between layers. Flat layers put those joints wherever the geometry puts them, often straight across the load. Thari Slicer takes the stress field from FEA and orients the layers and beads to it, so the filament carries the load along its length.

## Use it with your FEA

1. Model the part in mm. Run a linear static analysis in PrePoMax or CalculiX with stress output (S, on by default), one analysis per load case.
2. Open the app and load the `.frd` results file (open button or drop on the view). Add the part STL if you have it: it is overlaid on the FEA mesh as a check that both are in the same position and units. Slicing uses the mesh inside the `.frd`.
3. The part slices on load. Step through the tabs.

| Tab | Shows |
| --- | --- |
| Prepare | Part coloured by principal stress; STL overlay and alignment check |
| Mask | Bead direction per node: tension, compression, below threshold |
| Layers | Curved layers, layer slider, load-to-layer angle against flat layers |
| Toolpath | Bead paths, loaded zone highlighted, slider by layer |
| Twin | 5-axis playback: bed in Y, gantry in Z, head in X, B tilt, C rotation |

Exports: toolpath points (.csv), 5-axis G-code (experimental), curved layers (.obj), slice report (.json).

Input limits: ASCII CalculiX `.frd`, tetrahedral mesh (C3D4 or C3D10). Slicing takes 1.5 to 3.5 s for the 17,000-element examples; meshes up to a few hundred thousand elements stay workable.

## Method

1. **Vector mask.** At every FEA node the stress tensor is decomposed. The bead direction is the main tension direction, since FDM fails by layers separating under tension; nodes dominated by compression follow the compression direction. Nodes above 0.3 × the 95th-percentile stress are flagged as loaded.
2. **Layer direction field.** Per tetrahedron, the layer normal is projected onto a feasible set: within 10 deg of perpendicular to the bead direction in loaded elements (the load lies in the layer), within the 45 deg overhang limit on the skin, and within an optional nozzle tilt limit. Local projection alternates with smoothing over face neighbours.
3. **Layer field.** A scalar field is solved by least squares so its gradient follows the layer normals. Its level surfaces are the curved layers.
4. **Seam for closed sections.** A single-valued field cannot wind a helix round a tube, so under twist it collapses back to near-flat layers. The field may step by a whole number of layers across a half-plane through the part axis, giving multi-start helical layers. The step is solved; the seam is kept where the layers wind three or more layers per turn.
5. **Bead paths.** A second field, with its gradient perpendicular to the bead direction inside each layer, sets the bead spacing; its level lines on each layer are the bead paths.
6. **Twin.** Each waypoint carries a nozzle axis; B and C follow from it, and the head pivot sits a set distance up that axis.

Method after [S3-Slicer](https://guoxinfang.github.io/S3_Slicer) (Zhang, Fang et al., SIGGRAPH Asia 2022) and [Reinforced FDM](https://guoxinfang.github.io/ReinforcedFDM) (Fang, Zhang et al., SIGGRAPH Asia 2020). The tension-first direction rule and the seam for helical layers are additions in Thari. No code from either project is used.

## Results on the examples

| Example | Load to layer, loaded zone, median | Flat layers | Seam | Nozzle tilt, median | Elements over 60 deg tilt |
| --- | --- | --- | --- | --- | --- |
| Cone hull, twist, without seam | 37.4 deg | 41.7 deg | none | 0.0 deg | 0.0% |
| Cone hull, twist | 15.5 deg | 41.7 deg | 90-start helix | 12.0 deg | 0.5% |
| Cone hull, side load | 10.2 deg | 68.3 deg | none | 58.0 deg | 41.6% |
| L-bracket, in-plane bend | 0.0 deg | 0.0 deg | none | 0.0 deg | 0.0% |

- The seam is what makes torsion on a closed section work: 37.4 deg without it, 15.5 deg with it.
- A helical stack has one start count for the whole part; on a taper the ideal helix angle changes with radius, which limits the twist cone to 15.5 deg against a 10 deg target.
- The side-loaded cone aligns, but 41.6% of it needs more than 60 deg of nozzle tilt and 13.4% of its skin overhangs. Printing it upright is the wrong orientation for bending; part orientation search is not in 1A.
- The L-bracket's stress already lies in flat layers, so the layers stay flat and the beads curve round the corner instead.

![Bead paths on the L-bracket follow the stress round the corner](images/toolpath_bracket.png)

![Twin playback on the 5-axis head](images/twin.png)

## Checks

- The JavaScript app against the Python reference (`python/`) on the cone: layer field equal to 2e-7 mm at every node; mask, loaded zone, seam step, layer count and every metric identical.
- Bead volume: twist cone 203 m of bead against about 250 m from shell volume; L-bracket 56.5 m against 57.7 m.
- Browser: every tab on all three examples, `.frd` and STL upload, STL misalignment warning, playback, all exports, phone width, no page errors. Without WebGL the app still slices and reports; only the 3D view is replaced by a notice.

## Limits of 1A

- No FEA inside the app; results come from PrePoMax, CalculiX or another tool writing CalculiX `.frd`.
- One load case per slice; merging cases (hover, turn, landing) is not implemented.
- No part orientation search, no print-head collision check, no perimeters.
- G-code export is experimental: X Y Z of the head pivot with B and C. Check it against the machine's kinematics before printing.

## Repository

| Path | Content |
| --- | --- |
| `dist/Thari_Slicer_1A.html` | The app, no examples inside (0.6 MB) |
| `docs/index.html` | The demo with the three examples inlined, served by GitHub Pages |
| `app/` | App source: `src/core.js` (pipeline), `src/app.js` (interface, twin), build and tests |
| `python/` | Python reference: `vms_fea_to_mask.py`, `vms_layers.py` (vms: vector-mask slicing, the method) |
| `examples/` | Test parts: generator scripts, STL, CalculiX `.inp` and `.frd` results |

Build the app (Node 18+):

```
cd app
npm install
npm run examples
npm run build
```

Tests: `node test/node_run.mjs <file.frd> <auto|none>` runs the pipeline in Node; `node test/browser.cjs ../docs/index.html <out_dir> [file.frd]` runs the built demo in a headless browser (needs Playwright).

Python reference (`pip install -r python/requirements.txt`):

```
python python/vms_fea_to_mask.py examples/cone/cone_twist.frd examples/cone/cone_side.frd --out examples/cone/masks
python examples/run_cone_layers.py
```

Regenerate the example FEA (needs `pip install gmsh meshio` and `ccx` on PATH): `python examples/make_test_cone.py --out examples/cone` and `python examples/make_test_bracket.py --out examples/bracket`.

## Author

Rishi Nanthagopal. All rights reserved; no licence is granted for reuse at this stage.
