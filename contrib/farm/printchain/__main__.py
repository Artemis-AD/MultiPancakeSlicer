#!/usr/bin/env python3
"""PrintChain CLI for PHP / staff tools.

Phase 1 multi-copy:
  python -m printchain --input in.gcode.3mf --n 4 --output out.gcode.3mf

Playlist (Phase 2.0, same-filament only):
  python -m printchain playlist --item a.gcode.3mf:3 --item b.gcode.3mf:1 -o out.gcode.3mf

Studio multi-plate flatten:
  python -m printchain studio-multiplate -i studio.gcode.3mf -o out.gcode.3mf [--sequence-repeats 2]

Prints the output path on success. EngineError -> ``ERROR: …`` on stderr + exit 1.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .multi_copy import (
    EngineError,
    build_multi_copy,
    build_playlist,
    build_studio_multiplate,
)


def _die(message: str, code: int = 1) -> int:
    text = str(message).strip()
    if text.startswith("ERROR:"):
        sys.stderr.write(text + "\n")
    else:
        sys.stderr.write(f"ERROR: {text}\n")
    return code


def _parse_playlist_item(raw: str) -> tuple[str, int]:
    if ":" not in raw:
        raise argparse.ArgumentTypeError(
            f"playlist item must be path:repeats, got {raw!r}"
        )
    path, _, repeats_s = raw.rpartition(":")
    if path == "" or repeats_s == "":
        raise argparse.ArgumentTypeError(
            f"playlist item must be path:repeats, got {raw!r}"
        )
    try:
        repeats = int(repeats_s)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(
            f"playlist repeats must be an integer, got {repeats_s!r}"
        ) from exc
    if repeats < 1:
        raise argparse.ArgumentTypeError("playlist repeats must be >= 1")
    return path, repeats


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="printchain",
        description="PrintChain 3MF engine (multi-copy, playlist, studio multi-plate)",
    )
    sub = parser.add_subparsers(dest="command")

    parser.add_argument("--input", "-i", help="Input .gcode.3mf (Phase 1 multi-copy)")
    parser.add_argument("--n", type=int, help="Copy count (Phase 1 multi-copy)")
    parser.add_argument("--output", "-o", help="Output .gcode.3mf path")

    playlist = sub.add_parser("playlist", help="Phase 2.0 same-filament playlist")
    playlist.add_argument(
        "--item",
        action="append",
        dest="items",
        required=True,
        type=_parse_playlist_item,
        help="Input path:repeats (repeatable)",
    )
    playlist.add_argument("-o", "--output", required=True, help="Output .gcode.3mf path")
    playlist.add_argument("--template", help="Template 3MF (defaults to the first item)")

    studio = sub.add_parser("studio-multiplate", help="Flatten a Studio multi-plate 3MF")
    studio.add_argument("-i", "--input", required=True, help="Input Studio .gcode.3mf")
    studio.add_argument("-o", "--output", required=True, help="Output .gcode.3mf path")
    studio.add_argument(
        "--sequence-repeats",
        type=int,
        default=1,
        help="Repeat the plate sequence this many times (default 1)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)

    try:
        if args.command == "playlist":
            out = build_playlist(
                args.items,
                args.output,
                template_path=args.template,
            )
        elif args.command == "studio-multiplate":
            out = build_studio_multiplate(
                args.input,
                args.output,
                sequence_repeats=args.sequence_repeats,
            )
        else:
            if not args.input or args.n is None or not args.output:
                parser.error("Phase 1 multi-copy requires --input, --n, and --output")
            if args.n < 1:
                parser.error("--n must be >= 1")
            out = build_multi_copy(args.input, args.n, args.output)
    except EngineError as exc:
        return _die(str(exc))
    except OSError as exc:
        return _die(str(exc))

    print(str(Path(out)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
