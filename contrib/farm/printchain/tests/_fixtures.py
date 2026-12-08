"""Tiny in-memory .gcode.3mf builders for PrintChain tests."""
from __future__ import annotations

import hashlib
import io
import zipfile
from pathlib import Path

DEFAULT_IDENTITY = {
    "filament_type": "PLA",
    "filament_colour": "#00AE42",
    "filament_settings_id": "Generic PLA @BBL X1C",
    "filament_map": "1",
    "nozzle_diameter": "0.4",
    "printer_model": "Bambu Lab X1 Carbon",
}


def config_block(identity: dict[str, str] | None = None) -> str:
    merged = dict(DEFAULT_IDENTITY)
    if identity:
        merged.update(identity)
    lines = ["; CONFIG_BLOCK_START"]
    for key, value in merged.items():
        lines.append(f"; {key} = {value}")
    lines.append("; CONFIG_BLOCK_END")
    return "\n".join(lines) + "\n"


def plate_gcode(
    body: str = "G1 X10 Y10 F3000\n",
    *,
    filament_header: int = 1,
    identity: dict[str, str] | None = None,
) -> bytes:
    header = f"; HEADER\n; filament: {filament_header}\n"
    return (header + config_block(identity) + body).encode("utf-8")


def write_3mf(
    path: str | Path,
    plates: dict[int, bytes],
    extras: dict[str, bytes] | None = None,
    include_md5: bool = True,
) -> Path:
    path = Path(path)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", b"<Types/>")
        zf.writestr("Metadata/project.json", b'{"name":"fixture"}')
        for index, data in plates.items():
            name = f"Metadata/plate_{index}.gcode"
            zf.writestr(name, data)
            if include_md5:
                zf.writestr(name + ".md5", hashlib.md5(data).hexdigest().encode("ascii"))
            zf.writestr(f"Metadata/plate_{index}.json", f'{{"index":{index}}}'.encode("ascii"))
        if extras:
            for name, data in extras.items():
                zf.writestr(name, data)
    return path


def read_member(path: str | Path, name: str) -> bytes:
    with zipfile.ZipFile(path) as zf:
        return zf.read(name)


def local_entry_bytes(path: str | Path, name: str) -> bytes:
    path = Path(path)
    with zipfile.ZipFile(path) as zf:
        info = zf.getinfo(name)
        start = info.header_offset
        infos = sorted(zf.infolist(), key=lambda item: item.header_offset)
        idx = next(i for i, item in enumerate(infos) if item.filename == name)
        end = infos[idx + 1].header_offset if idx + 1 < len(infos) else zf.start_dir
    return path.read_bytes()[start:end]


def zip_names(path: str | Path) -> list[str]:
    with zipfile.ZipFile(path) as zf:
        return zf.namelist()
