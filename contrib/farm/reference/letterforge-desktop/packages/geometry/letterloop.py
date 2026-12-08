"""Desktop adapter for Aussie Manage's unchanged PrintChain conversion engine."""
from pathlib import Path
import re
import shutil
import tempfile
from zipfile import BadZipFile, ZipFile

from printchain import build_multi_copy, build_studio_multiplate, list_studio_plates


def convert(request: dict) -> dict:
    repeats = request.get("repeats")
    if type(repeats) is not int or not 1 <= repeats <= 99:
        raise ValueError("Repeats must be a whole number between 1 and 99.")
    if request.get("stage1Confirmed") is not True:
        raise ValueError("Confirm the input was sliced with your tested auto-unload End G-code.")
    source_value = request.get("inputPath")
    output_value = request.get("outputDirectory")
    if not isinstance(source_value, str) or not source_value.lower().endswith(".gcode.3mf"):
        raise ValueError("Choose a plate-sliced Bambu .gcode.3mf file, not a project .3mf.")
    source = Path(source_value).resolve()
    if not source.is_file():
        raise ValueError("The plate-sliced file could not be found.")
    if not isinstance(output_value, str) or not output_value.strip():
        raise ValueError("Choose an output folder.")
    output_dir = Path(output_value).resolve()
    if not output_dir.is_dir():
        raise ValueError("The output folder must already exist.")
    # The original engine loads archive and expanded loop bodies into memory.
    if source.stat().st_size > 256 * 1024 * 1024:
        raise ValueError("Input exceeds the 256 MB LetterLoop limit. Split the job into smaller files.")
    try:
        with ZipFile(source) as archive:
            entries = archive.infolist()
            if len(entries) > 10000 or len({item.filename for item in entries}) != len(entries):
                raise ValueError("The sliced archive has duplicate entries or too many files.")
            expanded = sum(item.file_size for item in entries)
            plate_bytes = sum(item.file_size for item in entries if re.fullmatch(r"Metadata/plate_\d+\.gcode", item.filename))
            if expanded > 256 * 1024 * 1024 or plate_bytes * repeats > 256 * 1024 * 1024:
                raise ValueError("Expanded print chain exceeds 256 MB. Reduce repeats or split the job.")
        plates = list_studio_plates(source)
    except BadZipFile as exc:
        raise ValueError("This is not a valid sliced 3MF archive. Export the plate sliced file again.") from exc
    if not plates:
        raise ValueError("No sliced plates found. In Bambu Studio use File → Export → Export plate sliced file.")
    stem = re.sub(r"[^a-zA-Z0-9._-]+", "_", source.name[:-10]).strip("._-") or "print"
    name = (stem if stem.startswith("PC_") else "PC_" + stem) + ".gcode.3mf"
    # Unique folders avoid overwriting either source files or previous conversions.
    folder = Path(tempfile.mkdtemp(prefix="LetterLoop-", dir=output_dir))
    try:
        temporary = folder / "chain.partial"
        if len(plates) >= 2:
            build_studio_multiplate(source, temporary, sequence_repeats=repeats)
        else:
            build_multi_copy(source, repeats, temporary)
        target = folder / name
        temporary.replace(target)
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return {"path": str(target), "name": name, "plateCount": len(plates), "loops": len(plates) * repeats}
