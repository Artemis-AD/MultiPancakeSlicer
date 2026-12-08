"""PrintChain 3MF engine: Phase 1 multi-copy, Phase 2.0 playlist, Studio flatten."""
from __future__ import annotations

import hashlib
import re
import struct
import zlib
from pathlib import Path
from typing import BinaryIO, Iterable, Sequence
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

PLATE_NAME = "Metadata/plate_1.gcode"
PLATE_MD5_NAME = "Metadata/plate_1.gcode.md5"
_PLATE_GCODE_RE = re.compile(r"^Metadata/plate_(\d+)\.gcode$")
_OMIT_PLATE_RE = re.compile(r"^Metadata/plate_(\d+)\.(gcode(?:\.md5)?|json)$")
_IDENTITY_FILAMENT_KEYS = (
    "filament_type",
    "filament_colour",
    "filament_settings_id",
    "filament_map",
)
_IDENTITY_MACHINE_KEYS = (
    "nozzle_diameter",
    "printer_model",
)
_IDENTITY_KEYS = _IDENTITY_FILAMENT_KEYS + _IDENTITY_MACHINE_KEYS
_CONFIG_START = "; CONFIG_BLOCK_START"
_CONFIG_END = "; CONFIG_BLOCK_END"

_LOCAL_SIG = b"PK\x03\x04"
_CENTRAL_SIG = b"PK\x01\x02"
_EOCD_SIG = b"PK\x05\x06"


class EngineError(Exception):
    """PrintChain rejected the job (missing plate, identity mismatch, bad n)."""


def filament_identity(gcode: bytes) -> tuple[str, ...]:
    """CONFIG AMS + machine identity. HEADER ``; filament: N`` is usage, not identity."""
    text = gcode.decode("utf-8", errors="replace")
    values: dict[str, str] = {key: "" for key in _IDENTITY_KEYS}
    in_config = False
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if line == _CONFIG_START:
            in_config = True
            continue
        if line == _CONFIG_END:
            break
        if not in_config:
            continue
        if line.startswith(";"):
            line = line[1:].strip()
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key in values:
            values[key] = value.strip()
    return tuple(f"{key}={values[key]}" for key in _IDENTITY_KEYS)


def _ensure_trailing_newline(body: bytes) -> bytes:
    if body.endswith(b"\n"):
        return body
    return body + b"\n"


def flatten_loop_bodies(bodies: Sequence[bytes]) -> bytes:
    n = len(bodies)
    if n < 1:
        raise EngineError("LOOP flatten requires at least one body")
    chunks: list[bytes] = []
    for i, body in enumerate(bodies, 1):
        chunks.append(f"; === LOOP {i} OF {n} ===\n".encode("ascii"))
        chunks.append(_ensure_trailing_newline(body))
        if i < n:
            chunks.append(f"; === END OF LOOP {i} ===\n".encode("ascii"))
            chunks.append(b"; Preparing for next loop...\n")
            chunks.append(b"G4 S2 ; brief pause between loops\n")
            chunks.append(b"\n\n")
    return b"".join(chunks)


def _md5_hex(data: bytes) -> bytes:
    return hashlib.md5(data).hexdigest().encode("ascii")


def _as_path(path: str | Path) -> Path:
    return Path(path)


def _read_plate(zf: ZipFile, name: str = PLATE_NAME) -> bytes:
    try:
        return zf.read(name)
    except KeyError as exc:
        raise EngineError(f"missing {name}") from exc


def _identity_mismatch(left: tuple[str, ...], right: tuple[str, ...], where: str) -> None:
    if left == right:
        return
    raise EngineError(
        f"filament identity mismatch ({where}); Phase 2.1 AMS remapping is not implemented"
    )


def _omit_name(name: str, omit: bool | None) -> bool:
    if not omit:
        return False
    match = _OMIT_PLATE_RE.match(name)
    if not match:
        return False
    return int(match.group(1)) >= 2


def _member_span(zf: ZipFile, info: ZipInfo) -> tuple[int, int]:
    infos = sorted(zf.infolist(), key=lambda item: item.header_offset)
    idx = next(i for i, item in enumerate(infos) if item.header_offset == info.header_offset)
    start = info.header_offset
    if idx + 1 < len(infos):
        end = infos[idx + 1].header_offset
    else:
        end = zf.start_dir
    return start, end


def _dos_datetime(date_time: tuple[int, int, int, int, int, int]) -> tuple[int, int]:
    year, month, day, hour, minute, second = date_time
    dos_date = ((year - 1980) << 9) | (month << 5) | day
    dos_time = (hour << 11) | (minute << 5) | (second // 2)
    return dos_time, dos_date


def _compress(data: bytes, compress_type: int) -> bytes:
    if compress_type == ZIP_STORED:
        return data
    if compress_type == ZIP_DEFLATED:
        compressor = zlib.compressobj(zlib.Z_DEFAULT_COMPRESSION, zlib.DEFLATED, -15)
        return compressor.compress(data) + compressor.flush()
    raise EngineError(f"unsupported zip compression {compress_type}")


def _write_local_and_data(
    dest: BinaryIO,
    filename: str,
    data: bytes,
    *,
    compress_type: int,
    date_time: tuple[int, int, int, int, int, int],
) -> dict:
    encoded_name = filename.encode("utf-8")
    compressed = _compress(data, compress_type)
    crc = zlib.crc32(data) & 0xFFFFFFFF
    dos_time, dos_date = _dos_datetime(date_time)
    header_offset = dest.tell()
    dest.write(
        struct.pack(
            "<4sHHHHHIIIHH",
            _LOCAL_SIG,
            20,
            0,
            compress_type,
            dos_time,
            dos_date,
            crc,
            len(compressed),
            len(data),
            len(encoded_name),
            0,
        )
    )
    dest.write(encoded_name)
    dest.write(compressed)
    return {
        "filename": filename,
        "create_version": 20,
        "create_system": 0,
        "extract_version": 20,
        "flag_bits": 0,
        "compress_type": compress_type,
        "date_time": date_time,
        "CRC": crc,
        "compress_size": len(compressed),
        "file_size": len(data),
        "extra": b"",
        "comment": b"",
        "internal_attr": 0,
        "external_attr": 0,
        "header_offset": header_offset,
    }


def _central_record(entry: dict) -> bytes:
    encoded_name = entry["filename"].encode("utf-8")
    extra = entry["extra"] or b""
    comment = entry["comment"] or b""
    dos_time, dos_date = _dos_datetime(entry["date_time"])
    return (
        struct.pack(
            "<4sHHHHHHIIIHHHHHII",
            _CENTRAL_SIG,
            entry["create_version"] | (entry["create_system"] << 8),
            entry["extract_version"],
            entry["flag_bits"],
            entry["compress_type"],
            dos_time,
            dos_date,
            entry["CRC"],
            entry["compress_size"],
            entry["file_size"],
            len(encoded_name),
            len(extra),
            len(comment),
            0,
            entry["internal_attr"],
            entry["external_attr"],
            entry["header_offset"],
        )
        + encoded_name
        + extra
        + comment
    )


def _eocd(entry_count: int, cd_size: int, cd_offset: int) -> bytes:
    return struct.pack(
        "<4sHHHHIIH",
        _EOCD_SIG,
        0,
        0,
        entry_count,
        entry_count,
        cd_size,
        cd_offset,
        0,
    )


def _info_entry(info: ZipInfo, header_offset: int) -> dict:
    extra = info.extra if isinstance(info.extra, (bytes, bytearray)) else b""
    comment = info.comment if isinstance(info.comment, (bytes, bytearray)) else b""
    return {
        "filename": info.filename,
        "create_version": info.create_version,
        "create_system": info.create_system,
        "extract_version": info.extract_version,
        "flag_bits": info.flag_bits,
        "compress_type": info.compress_type,
        "date_time": info.date_time,
        "CRC": info.CRC,
        "compress_size": info.compress_size,
        "file_size": info.file_size,
        "extra": bytes(extra),
        "comment": bytes(comment),
        "internal_attr": info.internal_attr,
        "external_attr": info.external_attr,
        "header_offset": header_offset,
    }


def _pack_3mf(
    src: str | Path,
    dest: str | Path,
    replacements: dict[str, bytes],
    omit: bool | None = None,
) -> Path:
    src = _as_path(src)
    dest = _as_path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    raw_src = src.read_bytes()

    with ZipFile(src, "r") as zf:
        infos = list(zf.infolist())
        by_name = {info.filename: info for info in infos}
        keep: list[ZipInfo] = []
        for info in infos:
            if info.filename in replacements:
                keep.append(info)
                continue
            if _omit_name(info.filename, omit):
                continue
            keep.append(info)

        written: list[dict] = []
        with dest.open("wb") as out:
            for info in keep:
                if info.filename in replacements:
                    written.append(
                        _write_local_and_data(
                            out,
                            info.filename,
                            replacements[info.filename],
                            compress_type=info.compress_type
                            if info.compress_type in (ZIP_STORED, ZIP_DEFLATED)
                            else ZIP_DEFLATED,
                            date_time=info.date_time,
                        )
                    )
                    continue
                start, end = _member_span(zf, info)
                header_offset = out.tell()
                out.write(raw_src[start:end])
                written.append(_info_entry(info, header_offset))

            for name, data in replacements.items():
                if name in by_name:
                    continue
                template = by_name.get(PLATE_NAME)
                compress_type = (
                    template.compress_type
                    if template is not None
                    and template.compress_type in (ZIP_STORED, ZIP_DEFLATED)
                    else ZIP_DEFLATED
                )
                date_time = template.date_time if template is not None else (2020, 1, 1, 0, 0, 0)
                insert_at = next(
                    (i + 1 for i, entry in enumerate(written) if entry["filename"] == PLATE_NAME),
                    len(written),
                )
                new_entry = _write_local_and_data(
                    out,
                    name,
                    data,
                    compress_type=compress_type,
                    date_time=date_time,
                )
                written.insert(insert_at, new_entry)

            cd_offset = out.tell()
            cd_blob = b"".join(_central_record(entry) for entry in written)
            out.write(cd_blob)
            out.write(_eocd(len(written), len(cd_blob), cd_offset))

    return dest


def _require_n(n: int, label: str = "n") -> int:
    try:
        value = int(n)
    except (TypeError, ValueError) as exc:
        raise EngineError(f"{label} must be an integer >= 1") from exc
    if value < 1:
        raise EngineError(f"{label} must be >= 1")
    return value


def build_multi_copy(input_path: str | Path, n: int, output_path: str | Path) -> Path:
    copies = _require_n(n)
    src = _as_path(input_path)
    with ZipFile(src, "r") as zf:
        body = _read_plate(zf)
    flattened = flatten_loop_bodies([body] * copies)
    return _pack_3mf(
        src,
        output_path,
        {PLATE_NAME: flattened, PLATE_MD5_NAME: _md5_hex(flattened)},
    )


build_multicopy = build_multi_copy


def _playlist_items(
    items: Iterable[tuple[str | Path, int] | Sequence[object]],
) -> list[tuple[Path, int]]:
    parsed: list[tuple[Path, int]] = []
    for item in items:
        if not isinstance(item, (tuple, list)) or len(item) < 2:
            raise EngineError("playlist item must be (path, repeats)")
        path = _as_path(item[0])  # type: ignore[index]
        repeats = _require_n(item[1], "repeats")  # type: ignore[index]
        parsed.append((path, repeats))
    if parsed == []:
        raise EngineError("playlist requires at least one item")
    return parsed


def build_playlist(
    items: Iterable[tuple[str | Path, int] | Sequence[object]],
    output_path: str | Path,
    template_path: str | Path | None = None,
) -> Path:
    parsed = _playlist_items(items)
    template = _as_path(template_path) if template_path is not None else parsed[0][0]
    with ZipFile(template, "r") as zf:
        template_gcode = _read_plate(zf)
    template_id = filament_identity(template_gcode)

    bodies: list[bytes] = []
    for path, repeats in parsed:
        with ZipFile(path, "r") as zf:
            gcode = _read_plate(zf)
        _identity_mismatch(template_id, filament_identity(gcode), path.name)
        bodies.extend([gcode] * repeats)

    flattened = flatten_loop_bodies(bodies)
    return _pack_3mf(
        template,
        output_path,
        {PLATE_NAME: flattened, PLATE_MD5_NAME: _md5_hex(flattened)},
    )


def list_studio_plates(path: str | Path) -> list[str]:
    with ZipFile(path, "r") as zf:
        found: list[tuple[int, str]] = []
        for name in zf.namelist():
            match = _PLATE_GCODE_RE.match(name)
            if match:
                found.append((int(match.group(1)), name))
    found.sort(key=lambda item: item[0])
    return [name for _index, name in found]


def build_studio_multiplate(
    input_path: str | Path,
    output_path: str | Path,
    sequence_repeats: int = 1,
) -> Path:
    repeats = _require_n(sequence_repeats, "sequence_repeats")
    src = _as_path(input_path)
    plates = list_studio_plates(src)
    if plates == []:
        raise EngineError(f"missing {PLATE_NAME}")

    with ZipFile(src, "r") as zf:
        plate_bodies = [_read_plate(zf, name) for name in plates]
    template_id = filament_identity(plate_bodies[0])
    for name, body in zip(plates[1:], plate_bodies[1:]):
        _identity_mismatch(template_id, filament_identity(body), name)

    bodies = plate_bodies * repeats
    flattened = flatten_loop_bodies(bodies)
    return _pack_3mf(
        src,
        output_path,
        {PLATE_NAME: flattened, PLATE_MD5_NAME: _md5_hex(flattened)},
        omit=True,
    )
