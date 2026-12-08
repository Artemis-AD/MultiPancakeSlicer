#!/usr/bin/env python3
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from printchain.multi_copy import (  # noqa: E402
    EngineError,
    build_studio_multiplate,
    list_studio_plates,
)
from printchain.tests._fixtures import (  # noqa: E402
    plate_gcode,
    read_member,
    write_3mf,
    zip_names,
)


class StudioMultiplateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_list_studio_plates_sorted_by_n(self) -> None:
        src = write_3mf(
            self.dir / "studio.gcode.3mf",
            {
                2: plate_gcode("G1 X2\n"),
                1: plate_gcode("G1 X1\n"),
                10: plate_gcode("G1 X10\n"),
            },
        )
        self.assertEqual(
            list_studio_plates(src),
            [
                "Metadata/plate_1.gcode",
                "Metadata/plate_2.gcode",
                "Metadata/plate_10.gcode",
            ],
        )

    def test_omit_extra_plate_members(self) -> None:
        src = write_3mf(
            self.dir / "studio.gcode.3mf",
            {1: plate_gcode("G1 X1\n"), 2: plate_gcode("G1 X2\n")},
        )
        out = self.dir / "flat.gcode.3mf"
        build_studio_multiplate(src, out)
        names = zip_names(out)
        self.assertIn("Metadata/plate_1.gcode", names)
        self.assertIn("Metadata/plate_1.gcode.md5", names)
        self.assertNotIn("Metadata/plate_2.gcode", names)
        self.assertNotIn("Metadata/plate_2.gcode.md5", names)
        self.assertNotIn("Metadata/plate_2.json", names)

    def test_flatten_plate_order_and_loops(self) -> None:
        src = write_3mf(
            self.dir / "studio.gcode.3mf",
            {1: plate_gcode("G1 X1 ;P1\n"), 2: plate_gcode("G1 X2 ;P2\n")},
        )
        out = self.dir / "flat.gcode.3mf"
        build_studio_multiplate(src, out)
        gcode = read_member(out, "Metadata/plate_1.gcode").decode("utf-8")
        self.assertIn("; === LOOP 1 OF 2 ===", gcode)
        self.assertIn("; === LOOP 2 OF 2 ===", gcode)
        self.assertLess(gcode.index("G1 X1 ;P1"), gcode.index("G1 X2 ;P2"))
        self.assertIn("G4 S2 ; brief pause between loops", gcode)

    def test_sequence_repeats_repeats_whole_cycle(self) -> None:
        src = write_3mf(
            self.dir / "studio.gcode.3mf",
            {1: plate_gcode("G1 X1 ;P1\n"), 2: plate_gcode("G1 X2 ;P2\n")},
        )
        out = self.dir / "flat.gcode.3mf"
        build_studio_multiplate(src, out, sequence_repeats=2)
        gcode = read_member(out, "Metadata/plate_1.gcode").decode("utf-8")
        self.assertIn("; === LOOP 1 OF 4 ===", gcode)
        self.assertIn("; === LOOP 4 OF 4 ===", gcode)
        self.assertEqual(gcode.count("G1 X1 ;P1"), 2)
        self.assertEqual(gcode.count("G1 X2 ;P2"), 2)
        first_p2 = gcode.index("G1 X2 ;P2")
        second_p1 = gcode.index("G1 X1 ;P1", first_p2)
        self.assertGreater(second_p1, first_p2)

    def test_identity_mismatch_across_plates(self) -> None:
        src = write_3mf(
            self.dir / "studio.gcode.3mf",
            {
                1: plate_gcode(),
                2: plate_gcode(identity={"filament_colour": "#0000FF"}),
            },
        )
        with self.assertRaises(EngineError) as ctx:
            build_studio_multiplate(src, self.dir / "out.gcode.3mf")
        message = str(ctx.exception).lower()
        self.assertIn("identity", message)
        self.assertIn("phase 2.1", message)


if __name__ == "__main__":
    unittest.main()
