import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

GEOMETRY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(GEOMETRY))
from letterloop import convert
from printchain import EngineError
from printchain.tests._fixtures import plate_gcode, read_member, write_3mf


class LetterLoopTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = write_3mf(self.root / "test.gcode.3mf", {1: plate_gcode()}, extras={"Metadata/ams.json": b"keep me"})
        self.request = dict(inputPath=str(self.source), outputDirectory=str(self.root), repeats=2, stage1Confirmed=True)

    def test_repeats_preserve_source_and_metadata_and_checksum(self):
        original = self.source.read_bytes()
        first = convert(self.request)
        second = convert(self.request)
        self.assertNotEqual(first["path"], second["path"])
        self.assertEqual(first["name"], "PC_test.gcode.3mf")
        self.assertEqual(first["loops"], 2)
        self.assertEqual(self.source.read_bytes(), original)
        body = read_member(first["path"], "Metadata/plate_1.gcode")
        self.assertIn(b"LOOP 2 OF 2", body)
        self.assertEqual(read_member(first["path"], "Metadata/ams.json"), b"keep me")
        self.assertEqual(read_member(first["path"], "Metadata/plate_1.gcode.md5"), hashlib.md5(body).hexdigest().encode())

    def test_multiplate_numeric_order_and_sequence_repeats(self):
        write_3mf(self.source, {10: plate_gcode("; TEN\n"), 2: plate_gcode("; TWO\n"), 1: plate_gcode("; ONE\n")})
        result = convert(self.request)
        self.assertEqual(result["loops"], 6)
        body = read_member(result["path"], "Metadata/plate_1.gcode")
        self.assertLess(body.index(b"; TWO"), body.index(b"; TEN"))

    def test_invalid_repeats_and_unconfirmed_rejected_without_outputs(self):
        for count in (0, 100, 1.5, True, "2"):
            with self.subTest(count=count), self.assertRaises(ValueError):
                convert({**self.request, "repeats": count})
        with self.assertRaises(ValueError):
            convert({**self.request, "stage1Confirmed": False})
        self.assertEqual(list(self.root.glob("LetterLoop-*")), [])

    def test_project_corrupt_and_unsliced_files_rejected(self):
        with self.assertRaises(ValueError):
            convert({**self.request, "inputPath": str(self.root / "project.3mf")})
        self.source.write_text("not a zip")
        with self.assertRaisesRegex(ValueError, "valid sliced"):
            convert(self.request)
        write_3mf(self.source, {})
        with self.assertRaisesRegex(ValueError, "No sliced plates"):
            convert(self.request)

    def test_filament_mismatch_surfaces_and_cleans_output(self):
        write_3mf(self.source, {1: plate_gcode(), 2: plate_gcode(identity={"filament_type": "PETG"})})
        with self.assertRaisesRegex(EngineError, "filament identity mismatch"):
            convert(self.request)
        self.assertEqual(list(self.root.glob("LetterLoop-*")), [])

    def test_worker_protocol_runs_real_engine(self):
        request = {**self.request, "command": "printchain", "protocolVersion": 1, "requestId": "loop-test"}
        run = subprocess.run([sys.executable, str(GEOMETRY / "letterforge_worker.py")], input=json.dumps(request) + "\n", text=True, capture_output=True, check=True)
        events = [json.loads(line) for line in run.stdout.splitlines()]
        self.assertEqual(events[-1]["event"], "completed", events)
        self.assertTrue(Path(events[-1]["payload"]["path"]).is_file())

    def test_auto_unload_ejection_height_never_below_five(self):
        path = GEOMETRY.parents[1] / "apps/desktop/src/letterloop/auto-unload.gcode"
        code = path.read_text(encoding="utf-8")
        ejection = code.split("PUSH SECTION", 1)[1]
        expressions = re.findall(r"\bZ\{([^}]+)\}", ejection)
        self.assertEqual(len(expressions), 2)
        for height in (0, 0.2, 1, 5, 9.9, 10, 15, 100, 200):
            for expression in expressions:
                self.assertGreaterEqual(eval(expression, {"__builtins__": {}, "max": max}, {"max_layer_z": height}), 5)
        self.assertNotRegex(ejection, r"\bZ-\d")
        self.assertNotRegex(code, r"(?m)^\s*(?:G28|M17|M18|M84|M620|M621|T255)\b")
        self.assertNotRegex(code, r"\bZ-\d")
        self.assertLess(code.index("G90"), code.index("G1 "))


if __name__ == "__main__":
    unittest.main()
