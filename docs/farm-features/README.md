# Farm features: auto unload, multiple copies, print all plates

Status: **reference material only.** Nothing in this folder or in `contrib/farm/` is wired into Pancake's slicer, web UI, server, desktop shell, build, or send/print flow, and no default behaviour changes. Nothing here sends a file to a printer or starts a print.

This document gathers everything that already exists in Aaron's other repositories for three print-farm features, explains exactly how each one works today, and proposes (without implementing) how each could later be integrated into Pancake.

| Feature | What it does | Existing code | Copied to |
| --- | --- | --- | --- |
| 1. Plate auto unload | End G-code that cools the bed, bends the flexible plate and sweeps the finished part off the bed (FarmLoop Stage 1 hardware) | `letterforge-desktop` `apps/desktop/src/letterloop/auto-unload.gcode` | `contrib/farm/gcode/auto-unload/` |
| 2. Multiple copies | One plate-sliced `.gcode.3mf` repeated N times in one file | PrintChain engine `build_multi_copy` (Aussie-Manage, identical copy in letterforge-desktop) | `contrib/farm/printchain/` |
| 3. Print all plates with unloads | A multi-plate `.gcode.3mf` flattened into one sequential job, optionally repeated | PrintChain engine `build_studio_multiplate` | `contrib/farm/printchain/` |

Per-file provenance (source repo, path, commit, sha256) is in [`contrib/farm/README.md`](../../contrib/farm/README.md).

---

## 0. Where the material came from, and what is missing

### Artemis-AD/Aussie-Manage (private, default branch `master`, searched at `9d09906bc6fd`)

All 420 remote branches and the full history (1,467 commits) were searched for `farmloop`, `printchain`, `auto unload`, `eject`, `bed push`, `LOOP k OF N`, `plate_N.gcode`, `multi copy`, `.gcode.3mf` and the G-code signatures of the unload block.

Found:

- **PrintChain engine** (Python, stdlib only): `selfquote/python/printchain/` with 19 unit tests. Added in PR [#109](https://github.com/Artemis-AD/Aussie-Manage/pull/109) (commit `51296ab`, "Mike 2" backend). This is the canonical multi-copy and multi-plate implementation.
- **PHP engine wrapper** `tools/printchain/cli.php` (PR #109): auto-detects 2+ plates → `studio-multiplate`, else `multi_copy`; names output `PC_<stem>.gcode.3mf`.
- **Staff page** `printchain.php` + `includes/printchain.php` (PR [#108](https://github.com/Artemis-AD/Aussie-Manage/pull/108), commit `8ded496`): upload → convert → download. No printer communication.
- PHP tests for all three.
- Branches `cursor/printchain-engine-071a` and `cursor/printchain-staff-ui-2868` contain nothing that is not already on `master`.

Not found: any auto-unload / eject / bed-push G-code, any printer-specific end G-code, any FarmLoop `@fl:` substitution code. The PR #109 description confirms the rename: *"Branding is PrintChain (not FarmLoop). G-code still uses LOOP / `G4 S2` bridges. Export download names use the `PC_` prefix."*

### Artemis-AD/letterforge-desktop (private, default branch `main`, searched at `160aea24bc76`)

All 61 remote branches and full history (342 commits) searched the same way.

Found (all added in commit `2d59d6a`, "Add beta access, email delivery and LetterLoop…"):

- **The only auto-unload G-code in any of Aaron's repositories**: `apps/desktop/src/letterloop/auto-unload.gcode`. It has never been changed since it was added.
- `packages/geometry/printchain/` — byte-identical copy of the Aussie-Manage engine.
- `packages/geometry/letterloop.py` — desktop adapter with input validation, a 256 MB size cap, 1–99 repeats, unique output folders and cleanup on failure.
- `packages/geometry/tests/test_letterloop.py` — includes a safety test on the unload block (sweep Z never below 5 mm, no negative Z, no `G28`/`M17`/`M18`/`M84`/AMS `M620`/`M621`/`T255` inside the block, `G90` before the first move).
- `apps/desktop/src/LetterLoopPanel.tsx` and `docs/LETTERLOOP.md` — UI and user instructions (FarmLoop Stage 1 install steps, where to paste the block).

### Missing (searched for, not present anywhere)

- **Per-printer auto-unload variants for X1C, P1P, P2S (or any other model) do not exist.** There is exactly one generic block. `LETTERLOOP.md` says it was *"extracted from the previously supplied AutoUnload preset"*, with machine names removed; that original preset file was never committed to either repo (no deleted files either), and a GitHub code search across every Artemis-AD repository finds no other copy. If Aaron still has the original Bambu Studio / FarmLoop presets for each printer, they should be added to `contrib/farm/gcode/auto-unload/` alongside this one.
- No FarmLoop-era code (the `@fl:` substitution engine) survives; only the LOOP marker format carried over into PrintChain.
- No code that injects the unload between plates. In the existing design the unload always comes from each plate's own End G-code (see §3).
- Nothing for Prusa CORE One HF or Sovol SV08 Max.

---

## 1. Plate auto unload (bend and push), not the AMS filament unload

### How it works

The block runs at the end of a print, after the stock End G-code has retracted the filament to the AMS and turned the heaters off. On Bambu's CoreXY machines Z moves the bed: a larger Z lowers the bed away from the nozzle.

1. **Cooldown**: `M400`, `G90`, `M140 S0`, then `M190 S35` repeated 60 times. The bed must be cold so the part releases from the PEI plate. The repetition is how the source preset extends the wait; how long each `M190` blocks while *cooling* depends on firmware and was not verified.
2. **Bending**: six strokes of `G1 Z235` / `G1 Z200` at F12000. With FarmLoop Stage 1 hardware fitted at the bottom of the frame, driving the bed to the bottom flexes the spring-steel plate and pops the part loose.
3. **Push**: the bed comes up to `Z{max(max_layer_z - 10.0, 5.0)}` so the nozzle/toolhead sits 10 mm below the top of the tallest part (never lower than 5 mm above the bed). Then:
   - two central sweeps at X125 (Y250 → Y0 → Y250 → Y0) at F3000,
   - a right-to-left "rake" at F3000: from X220 down to X30 in 30 mm steps, each pass Y250 → Y0,
   - the same rake again at F12000.
   The toolhead pushes the part toward the front (Y0) and off the bed.
4. `M400` and hand back to the rest of the stock End G-code (final Z lift, park, motor current reduction).

The exact block, verbatim: [`contrib/farm/gcode/auto-unload/letterloop-auto-unload.gcode`](../../contrib/farm/gcode/auto-unload/letterloop-auto-unload.gcode).

### Where it goes in the End G-code

Insert it **once**, after filament retraction / AMS unload and before the final parking, motor-current reduction or motor shutdown. In Pancake's bundled Bambu profiles that point is directly after the timelapse block (`M623; end of "timelapse_record_flag"`) and before `M400 ; wait all motion done` / `M17 S`.

[`contrib/farm/gcode/auto-unload/bambu-common-end-gcode-with-auto-unload.example.gcode`](../../contrib/farm/gcode/auto-unload/bambu-common-end-gcode-with-auto-unload.example.gcode) shows the result: it is Pancake's `fdm_bbl_3dp_001_common` `machine_end_gcode` with the block inserted at that point, generated mechanically from the two verbatim sources. It is an example for review, not a tested preset.

### Per-printer G-code

Only one block exists (see §0). In Pancake's own bundled profiles (`engine/resources/profiles/BBL/machine/`), X1 Carbon, X1E, P1P, P1S and P2S 0.4 nozzle all inherit the **same** `machine_end_gcode` from `fdm_bbl_3dp_001_common`, so the insertion point and the example file above are the same for all of them. Applicability of the one block by geometry:

| Printer | Bed (Pancake profile) | Max Z | Block coordinates fit? | Notes |
| --- | --- | --- | --- | --- |
| Bambu Lab X1 Carbon | 256 × 256 | 250 | Yes (X30–220, Y0–250, Z200–235) | Requires FarmLoop Stage 1 hardware for this model |
| Bambu Lab X1E | 256 × 256 | 250 | Yes | Same as X1C |
| Bambu Lab P1P | 256 × 256 | 250 | Yes | Same as X1C |
| Bambu Lab P1S | 256 × 256 | 250 | Yes | Same as X1C |
| Bambu Lab P2S | 256 × 256 | 256 | Yes | Profile allows Z256 but the shared stock End G-code still caps at Z250; check FarmLoop Stage 1 support for P2S |
| Bambu Lab H2D | 350 × 320 | 325 | Unknown | No variant exists; coordinates must be re-derived |
| Prusa CORE One HF | 250 × 220 | 270 | **No** (Y250 is outside a 220 mm Y range) | Different end G-code; no variant exists |
| Sovol SV08 Max | 500 × 500 | 500 | **No** (coordinates only cover a corner of the bed) | Different end G-code; no variant exists |

"Fits" only means the coordinates are inside the printable volume. Whether bending at Z200–235 actually flexes the plate depends on the installed FarmLoop Stage 1 parts. The source states: *"Hardware behaviour has not been physically tested by this integration."*

### Requirements and safety notes carried over from the source

- The slicer must support `max_layer_z` and `max()` in custom G-code. Pancake's engine does (`engine/src/libslic3r/PlaceholderParser.cpp` implements `min`/`max`; `GCode.cpp` sets `max_layer_z` for the End G-code).
- The block contains no negative Z, no homing, no motor enable/disable and no AMS commands. Keep it that way: the user's existing Start G-code and the rest of the End G-code stay unchanged.
- Run a supervised test per printer before chaining prints. Keep the original printer preset for ordinary printing.
- Hardware sources referenced by the LetterLoop UI: 3D Farmers on MakerWorld (`@3DFarmers`), their YouTube install videos, and the compatibility guide at `help.3d-farmers.com`.

---

## 2. Multiple copies (N sequential repeats of one plate)

Implemented by `build_multi_copy(input_path, n, output_path)` in [`contrib/farm/printchain/multi_copy.py`](../../contrib/farm/printchain/multi_copy.py).

### Rules

1. Input is a **plate-sliced** Bambu `.gcode.3mf` (Bambu Studio: File → Export → Export plate sliced file), not a project `.3mf`.
2. Read `Metadata/plate_1.gcode` in full: HEADER block, CONFIG block and the executable G-code, including the machine's own Start and End G-code. Nothing is stripped or substituted (no FarmLoop `@fl:` placeholders).
3. Concatenate that body N times:

   ```gcode
   ; === LOOP 1 OF N ===
   <entire plate_1.gcode, newline-terminated>
   ; === END OF LOOP 1 ===
   ; Preparing for next loop...
   G4 S2 ; brief pause between loops


   ; === LOOP 2 OF N ===
   <entire plate_1.gcode>
   ...
   ; === LOOP N OF N ===
   <entire plate_1.gcode>
   ```

   There is no `END OF LOOP` / `G4` bridge after the last loop, and N = 1 produces a single `LOOP 1 OF 1` with no bridge.
4. Write a new archive where **only** `Metadata/plate_1.gcode` and `Metadata/plate_1.gcode.md5` change. The md5 file is the 32-character lowercase hex digest of the new G-code with no trailing newline. Every other member (AMS/filament metadata, `slice_info.config`, `project_settings.config`, thumbnails, `plate_1.json`, content types, relationships) is copied **byte-for-byte**, including its original local header and compressed data, so Bambu's AMS filament mapping is preserved.
5. Output name: `PC_<sanitised stem>.gcode.3mf` (the stem is not double-prefixed if it already starts with `PC_`).

The unload between copies comes from the End G-code inside each copy, so the input must already have been sliced with the auto-unload block in its End G-code.

### Playlist (different files, same filament)

`build_playlist([(path, repeats), ...], output_path, template_path=None)` concatenates several single-plate files with the same LOOP format. The first item (or `template_path`) supplies every non-G-code archive member. Every item must have the same *filament identity* (below), otherwise it raises `EngineError("filament identity mismatch …; Phase 2.1 AMS remapping is not implemented")`. Playlist was CLI-only in Aussie-Manage and is not exposed by LetterLoop.

### Filament identity

Read from the `; CONFIG_BLOCK_START` … `; CONFIG_BLOCK_END` section of each plate's G-code: `filament_type`, `filament_colour`, `filament_settings_id`, `filament_map`, `nozzle_diameter`, `printer_model`. The HEADER line `; filament: N` is per-plate usage, not identity, and is ignored.

---

## 3. Print all plates with unloads (PrintChain, formerly "FarmLoop Stack")

Implemented by `build_studio_multiplate(input_path, output_path, sequence_repeats=1)`.

1. Input is a multi-plate plate-sliced `.gcode.3mf` (Bambu Studio: Export **all** plates sliced), containing `Metadata/plate_1.gcode` … `Metadata/plate_N.gcode`.
2. Plates are ordered **numerically** by N (`plate_2` before `plate_10`).
3. Every plate's filament identity must match plate 1, otherwise `EngineError`.
4. Bodies are `[plate_1, plate_2, …, plate_N] * sequence_repeats` and are flattened with exactly the same LOOP markers and `G4 S2` bridge as multi-copy, so `LOOP k OF (N × repeats)` counts globally.
5. The result is written as `Metadata/plate_1.gcode` + md5. `Metadata/plate_K.gcode`, `plate_K.gcode.md5` and `plate_K.json` for K ≥ 2 are **dropped** from the archive. All other members are raw-copied.
6. Output name `PC_<stem>.gcode.3mf`.

**The auto unload between plates is not injected by the engine.** Each plate already ends with the machine End G-code that it was sliced with; if that End G-code contains the auto-unload block, every plate ends with cooldown → bend → push, then the next plate's Start G-code heats and levels as normal. Aussie-Manage's `cli.php` and LetterLoop's `letterloop.py` both auto-select this mode when the archive has two or more plates, and use `repeats` as `sequence_repeats`.

CLI (from `contrib/farm/`):

```bash
python3 -m printchain --input in.gcode.3mf --n 4 --output PC_in.gcode.3mf
python3 -m printchain studio-multiplate -i all_plates.gcode.3mf -o PC_all.gcode.3mf --sequence-repeats 2
python3 -m printchain playlist --item a.gcode.3mf:3 --item b.gcode.3mf:1 -o PC_mix.gcode.3mf
python3 -m unittest discover -s printchain/tests -t .
```

The CLI only reads and writes local files.

---

## 4. Known pitfalls

- **No unload, no chain.** The engine never checks that the End G-code contains an unload. A chain sliced without it prints every copy on top of the previous part. LetterLoop guards this only with a "I tested auto unload" checkbox.
- **Each loop is a complete print.** Start G-code (homing, bed levelling, nozzle wipe, purge, flow calibration if enabled) runs again for every copy and plate. Disable per-print calibrations in the preset if they are not wanted every loop.
- **Printer-side estimates are for one loop.** `slice_info.config`, `plate_1.json` and thumbnails are copied unchanged, so time, weight and filament usage shown by the printer or Bambu Handy reflect a single copy (or plate 1). `M73` progress restarts from 0 % in every loop.
- **Leftover plate metadata after flattening.** Thumbnails (`plate_K.png`) and `slice_info.config` entries for plates ≥ 2 are kept; only the `plate_K` gcode/md5/json are dropped. Behaviour on the printer was not documented in the source repos.
- **No AMS remapping.** All plates (or playlist items) must use the same filament type, colour, settings id, `filament_map`, nozzle diameter and printer model. Differing per-plate filament assignments are rejected.
- **Size.** The engine holds the whole archive and every expanded loop in memory, and its hand-written ZIP writer has no ZIP64 support (32-bit sizes and offsets), so outputs must stay under 4 GiB. LetterLoop caps expanded size at 256 MB and repeats at 1–99; Aussie-Manage caps repeats at 99.
- **Repeated HEADER/CONFIG blocks.** Every loop carries its own `HEADER_BLOCK` and `CONFIG_BLOCK`. That is the known-working rule from past runs; G-code viewers and estimators may only read the first.
- **Fixed unload coordinates.** X30–220 / Y0–250 / Z200–235 are for 256 mm Bambu beds with FarmLoop Stage 1 fitted. They are not universal.
- **Non-planar jobs in Pancake.** Pancake sets `max_layer_z` to the non-planar ceiling when non-planar slicing is active, so the push height follows the highest non-planar surface. That is the right reference for "below the top of the part", but should be checked on a real non-planar print.
- **Windows hash note.** `letterforge-desktop/docs/LETTERLOOP.md` quotes `multi_copy.py` SHA256 `9363c062…`. That is the hash of the same file checked out with CRLF line endings; the LF bytes in git hash to `e9470e28…`. They are the same code.

---

## 5. Proposed integration into Pancake (not implemented)

Everything below is a proposal. Each step is opt-in, keeps defaults unchanged, and only produces files for download; the existing Send dialog stays the only way to send a file, and nothing here would start a print automatically.

### Phase A: auto unload as an opt-in end G-code snippet

- Ship the block as a named snippet, not as a default. Two options:
  1. a user-saved printer preset ("X1C – Farm auto unload") created from the stock preset with the block inserted at the point in §1, or
  2. a printer-level toggle that splices the block into `machine_end_gcode` at slice time, server-side, when the job profiles are resolved (`resolveJobProfiles` in `server/jobspec.go`).
- Gate it by `printer_model` and bed size (§1 table). Refuse on models with no verified variant (Prusa CORE One HF, Sovol SV08 Max, H2D) until a variant exists.
- Detect it afterwards by the `; LETTERLOOP AUTO UNLOAD BEGIN` marker in the sliced G-code, which Phases B and C can use as a hard precondition instead of a checkbox.
- Port the existing safety test (`test_auto_unload_ejection_height_never_below_five`) so the snippet is checked in CI.

### Phase B: multiple copies as a post-processing step

- Add an optional `copies` field to the slice request (`JobRequest` in `server/jobs.go`, validated in `server/jobspec.go`), default 1 = current behaviour.
- After the engine writes `gcode.3mf` (the `--gcode-3mf` output added around `server/jobs.go` line 810), run a Go port of `flatten_loop_bodies` + `_pack_3mf`: Go's `archive/zip` `Writer.Copy` copies members raw, which matches the "bit-identical other members" rule. Recompute `plate_1.gcode.md5`.
- For plain `.gcode` outputs (non-BBL printers, see `outputKind` in `web/src/slice-input.ts`) the same LOOP concatenation applies without the archive step.
- Name the download `PC_<name>.gcode.3mf` (download naming lives in `server/compat_orca.go`).
- `print_qualification` in `server/native_record.go` is keyed by the output's sha256; a post-processed file is new bytes and must either be re-qualified or shown as unqualified.
- Port the 19 engine unit tests to Go table tests using the same in-memory fixtures.

### Phase C: print all plates as one PrintChain

- Pancake slices one plate per job (`--plate-index`). An "Export all plates as PrintChain" action would slice each plate of the project (`server/project_plates.go` already enumerates plates), check filament identity across the plate outputs, then flatten `[plate_1 … plate_N] × repeats` into a single `plate_1.gcode`, using plate 1's archive as the template and dropping `plate_K` members as the engine does.
- Precondition: every plate's G-code contains the auto-unload marker (Phase A). Otherwise refuse with a clear message.
- Show the user the total loop count and that printer-side time and weight estimates cover one loop only (§4).
- Optionally correct the estimates by rewriting `slice_info.config` totals. That would break the "metadata identical" rule, so it needs testing against the AMS mapping first.

### Out of scope for every phase

- No automatic send or start. Chained files are downloaded and the user sends them through the existing flow by hand.
- No AMS remapping until it is designed and tested separately (the engine's "Phase 2.1").
