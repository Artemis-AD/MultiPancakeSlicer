#!/usr/bin/env python3
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from printchain.multi_copy import EngineError, build_playlist  # noqa: E402
from printchain.tests._fixtures import (  # noqa: E402
    local_entry_bytes,
    plate_gcode,
    read_member,
    write_3mf,
)


class PlaylistTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_global_loops_from_item_repeats(self) -> None:
        a = write_3mf(self.dir / "a.gcode.3mf", {1: plate_gcode("G1 X1 ;A\n")})
        b = write_3mf(self.dir / "b.gcode.3mf", {1: plate_gcode("G1 X2 ;B\n")})
        out = self.dir / "play.gcode.3mf"
        build_playlist([(str(a), 2), (str(b), 1)], out)
        gcode = read_member(out, "Metadata/plate_1.gcode").decode("utf-8")
        self.assertIn("; === LOOP 1 OF 3 ===", gcode)
        self.assertIn("; === LOOP 2 OF 3 ===", gcode)
        self.assertIn("; === LOOP 3 OF 3 ===", gcode)
        self.assertEqual(gcode.count("G1 X1 ;A"), 2)
        self.assertEqual(gcode.count("G1 X2 ;B"), 1)
        self.assertIn("G4 S2 ; brief pause between loops", gcode)
        self.assertNotIn("; === END OF LOOP 3 ===", gcode)

    def test_identity_mismatch_colour(self) -> None:
        a = write_3mf(self.dir / "a.gcode.3mf", {1: plate_gcode()})
        b = write_3mf(
            self.dir / "b.gcode.3mf",
            {1: plate_gcode(identity={"filament_colour": "#FF0000"})},
        )
        with self.assertRaises(EngineError) as ctx:
            build_playlist([(str(a), 1), (str(b), 1)], self.dir / "out.gcode.3mf")
        message = str(ctx.exception).lower()
        self.assertIn("identity", message)
        self.assertIn("phase 2.1", message)

    def test_identity_mismatch_slot(self) -> None:
        a = write_3mf(self.dir / "a.gcode.3mf", {1: plate_gcode()})
        b = write_3mf(
            self.dir / "b.gcode.3mf",
            {1: plate_gcode(identity={"filament_map": "2"})},
        )
        with self.assertRaises(EngineError) as ctx:
            build_playlist([(str(a), 1), (str(b), 1)], self.dir / "out.gcode.3mf")
        self.assertIn("identity", str(ctx.exception).lower())
        self.assertIn("Phase 2.1", str(ctx.exception))

    def test_identity_mismatch_printer(self) -> None:
        a = write_3mf(self.dir / "a.gcode.3mf", {1: plate_gcode()})
        b = write_3mf(
            self.dir / "b.gcode.3mf",
            {1: plate_gcode(identity={"printer_model": "Bambu Lab P1S"})},
        )
        with self.assertRaises(EngineError) as ctx:
            build_playlist([(str(a), 1), (str(b), 1)], self.dir / "out.gcode.3mf")
        self.assertIn("identity", str(ctx.exception).lower())

    def test_header_filament_usage_does_not_mismatch(self) -> None:
        a = write_3mf(self.dir / "a.gcode.3mf", {1: plate_gcode(filament_header=1)})
        b = write_3mf(self.dir / "b.gcode.3mf", {1: plate_gcode(filament_header=7)})
        out = self.dir / "play.gcode.3mf"
        build_playlist([(str(a), 1), (str(b), 1)], out)
        gcode = read_member(out, "Metadata/plate_1.gcode").decode("utf-8")
        self.assertIn("; === LOOP 1 OF 2 ===", gcode)
        self.assertIn("; === LOOP 2 OF 2 ===", gcode)

    def test_template_metadata_unchanged(self) -> None:
        extras = {"Auxiliaries/foo.bin": b"\x00\x01\x02keep"}
        a = write_3mf(self.dir / "a.gcode.3mf", {1: plate_gcode("G1 X1\n")}, extras=extras)
        b = write_3mf(self.dir / "b.gcode.3mf", {1: plate_gcode("G1 X2\n")})
        out = self.dir / "play.gcode.3mf"
        build_playlist([(str(a), 1), (str(b), 1)], out)
        self.assertEqual(
            local_entry_bytes(a, "Auxiliaries/foo.bin"),
            local_entry_bytes(out, "Auxiliaries/foo.bin"),
        )
        self.assertEqual(
            local_entry_bytes(a, "Metadata/project.json"),
            local_entry_bytes(out, "Metadata/project.json"),
        )


if __name__ == "__main__":
    unittest.main()
