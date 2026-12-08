# LetterLoop (Pro)

The desktop tab follows Artwork Cleanup → Letter generator → Jobs → LetterLoop.
It uses the existing Pro `jobs` entitlement, checked by the native worker boundary as well as the UI. No subscription migration or new service is required.

## Workflow

1. Fit the matching FarmLoop Stage 1 parts and test the auto-unload block in your existing End G-code.
2. Slice in Bambu Studio and export a **plate sliced .gcode.3mf**, not a project .3mf.
3. Choose the file, output folder, and 1–99 repeats in LetterLoop. Confirm the tested Stage 1 setup.
4. Create the chain, then use Show in folder. Each conversion gets a unique LetterLoop folder containing `PC_*.gcode.3mf`.

Single plates repeat N times. Multiple plates are combined in numeric order, and N repeats the whole sequence. AMS metadata is preserved; differing filament/machine identities produce the original engine error. Conversion preserves Start/End G-code already present in sliced plates; it does not inject ejection moves or send a file to a printer.

## Stage 1 resources

- Printed parts: https://makerworld.com/en/@3DFarmers
- Installation videos: https://www.youtube.com/@3DFarmers
- Model compatibility: https://help.3d-farmers.com/getting-started/compatibility/
- Supplier community: https://www.skool.com/3dfarmers

Use the installation instructions for the fitted Stage 1 hardware; current Stage 2 guides describe different hardware.

## Copyable auto-unload block

The UI supplies only `apps/desktop/src/letterloop/auto-unload.gcode`. Insert it once after filament retraction/unload and before final parking, motor-current reduction or motor shutdown. Keep the user's existing Start G-code and the remaining End G-code. Re-slice after saving the preset.

The block contains cooldown, six bending cycles, and the two sweep passes extracted from the previously supplied AutoUnload preset. It adds an explicit absolute-positioning command and bed-heating shutdown before that sequence. Full machine presets, startup/wiping, AMS unload commands, final parking and motor shutdown are not included.

Both sweep heights retain `max(max_layer_z - 10.0, 5.0)`. The block contains no negative Z moves. Fixed X30–220 / Y0–250 travel and Z200–235 bending strokes must match the installed hardware; removing machine names does not make these coordinates universal. The slicer must support `max_layer_z` and `max()` expressions. The UI states these requirements. Hardware behaviour has not been physically tested by this integration.

## Engine provenance and packaging

`packages/geometry/printchain` is copied from the supplied local Aussie Manage repository's `selfquote/python/printchain`. Its `multi_copy.py` SHA256 is `9363c062d5e6efaef3c00f2e6a67d724e9860833b6f40bbd870b5a738685a967`. The desktop adapter follows `printchain.php` → `includes/printchain.php` → `tools/printchain/cli.php` without shipping PHP, session handling, uploads, or server configuration.

`letterloop.py` adds local validation, bounded expanded archive size, non-overwriting output folders and failed-conversion cleanup. The PyInstaller spec includes the adapter and package. Native operations prevent print chains from displacing geometry jobs or being displaced by them. Forced process cancellation can leave an incomplete `.partial` file; only successful conversions publish the final `.gcode.3mf` filename.

Regression checks: `python -m unittest discover -s packages/geometry/printchain/tests` and `python -m unittest packages.geometry.tests.test_letterloop`.
