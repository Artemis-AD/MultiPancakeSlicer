#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from printchain.multi_copy import (  # noqa: E402
    EngineError,
    build_multi_copy,
    build_multicopy,
    filament_identity,
)
from printchain.tests._fixtures import (  # noqa: E402
    local_entry_bytes,
    plate_gcode,
    read_member,
    write_3mf,
    zip_names,
)


class MultiCopyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_public_alias(self) -> None:
        self.assertIs(build_multicopy, build_multi_copy)

    def test_phase1_loop_markers_and_g4(self) -> None:
        src = write_3mf(self.dir / "in.gcode.3mf", {1: plate_gcode("G1 X1\n")})
        out = self.dir / "out.gcode.3mf"
        build_multi_copy(src, 2, out)
        gcode = read_member(out, "Metadata/plate_1.gcode").decode("utf-8")
        self.assertIn("; === LOOP 1 OF 2 ===", gcode)
        self.assertIn("; === LOOP 2 OF 2 ===", gcode)
        self.assertIn("; === END OF LOOP 1 ===", gcode)
        self.assertIn("; Preparing for next loop...", gcode)
        self.assertIn("G4 S2 ; brief pause between loops", gcode)
        self.assertNotIn("; === END OF LOOP 2 ===", gcode)
        self.assertGreater(gcode.index("; === LOOP 1 OF 2 ==="), -1)
        self.assertLess(gcode.index("; === LOOP 1 OF 2 ==="), gcode.index("; === LOOP 2 OF 2 ==="))

    def test_phase1_md5_is_32_ascii_hex_no_newline(self) -> None:
        src = write_3mf(self.dir / "in.gcode.3mf", {1: plate_gcode()})
        out = self.dir / "out.gcode.3mf"
        build_multi_copy(src, 3, out)
        gcode = read_member(out, "Metadata/plate_1.gcode")
        md5 = read_member(out, "Metadata/plate_1.gcode.md5")
        self.assertEqual(md5, hashlib.md5(gcode).hexdigest().encode("ascii"))
        self.assertEqual(len(md5), 32)
        self.assertNotIn(b"\n", md5)
        self.assertRegex(md5.decode("ascii"), r"^[0-9a-f]{32}$")

    def test_other_members_bit_identical(self) -> None:
        extras = {"3D/3dmodel.model": b"<model>keep-me-raw</model>"}
        src = write_3mf(self.dir / "in.gcode.3mf", {1: plate_gcode()}, extras=extras)
        out = self.dir / "out.gcode.3mf"
        build_multi_copy(src, 4, out)
        self.assertEqual(
            local_entry_bytes(src, "3D/3dmodel.model"),
            local_entry_bytes(out, "3D/3dmodel.model"),
        )
        self.assertEqual(
            local_entry_bytes(src, "[Content_Types].xml"),
            local_entry_bytes(out, "[Content_Types].xml"),
        )
        self.assertEqual(read_member(src, "3D/3dmodel.model"), read_member(out, "3D/3dmodel.model"))

    def test_n_equals_one_has_single_loop_and_no_bridge(self) -> None:
        src = write_3mf(self.dir / "in.gcode.3mf", {1: plate_gcode("G1 X9\n")})
        out = self.dir / "out.gcode.3mf"
        build_multi_copy(src, 1, out)
        gcode = read_member(out, "Metadata/plate_1.gcode").decode("utf-8")
        self.assertIn("; === LOOP 1 OF 1 ===", gcode)
        self.assertNotIn("END OF LOOP", gcode)
        self.assertNotIn("G4 S2", gcode)
        self.assertIn("G1 X9", gcode)

    def test_missing_plate_raises(self) -> None:
        empty = self.dir / "empty.gcode.3mf"
        with zipfile_write(empty):
            pass
        out = self.dir / "out.gcode.3mf"
        with self.assertRaises(EngineError):
            build_multi_copy(empty, 2, out)

    def test_filament_identity_ignores_header_usage_count(self) -> None:
        a = plate_gcode(filament_header=1)
        b = plate_gcode(filament_header=9)
        self.assertEqual(filament_identity(a), filament_identity(b))
        self.assertTrue(all(part.startswith(key + "=") for key, part in zip(
            (
                "filament_type",
                "filament_colour",
                "filament_settings_id",
                "filament_map",
                "nozzle_diameter",
                "printer_model",
            ),
            filament_identity(a),
        )))
        joined = "\n".join(filament_identity(a))
        self.assertNotIn("filament: 1", joined)
        self.assertNotIn("filament: 9", joined)

    def test_n_must_be_at_least_one(self) -> None:
        src = write_3mf(self.dir / "in.gcode.3mf", {1: plate_gcode()})
        with self.assertRaises(EngineError):
            build_multi_copy(src, 0, self.dir / "out.gcode.3mf")


def zipfile_write(path: Path):
    import zipfile

    return zipfile.ZipFile(path, "w")


if __name__ == "__main__":
    unittest.main()
