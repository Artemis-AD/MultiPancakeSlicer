# contrib/farm: farm-feature source collected from other repos

Reference code and G-code for plate auto unload, multiple copies and print-all-plates (PrintChain). The design doc is [`docs/farm-features/README.md`](../../docs/farm-features/README.md).

Nothing here is part of Pancake's build, tests, server, web UI, desktop shell or send/print flow, and nothing here talks to a printer. CI path filters (`web/**`, `server/**`, `desktop/**`, `engine/**`) do not match `contrib/**`.

## Layout

| Path | What it is | Runnable here? |
| --- | --- | --- |
| `printchain/` | PrintChain engine (multi-copy, playlist, multi-plate flatten) and its 19 unit tests, stdlib-only Python | Yes, see below |
| `gcode/auto-unload/letterloop-auto-unload.gcode` | The only auto-unload (cool, bend, push) End G-code block found | Paste-in snippet |
| `gcode/auto-unload/bambu-common-end-gcode-with-auto-unload.example.gcode` | Example produced for this PR: Pancake's bundled `fdm_bbl_3dp_001_common` `machine_end_gcode` with the block inserted | Example only, untested on hardware |
| `reference/aussie-manage/` | PHP staff page, wrapper, engine CLI bridge and PHP tests, kept at their original relative paths | No (needs Aussie-Manage's PHP app) |
| `reference/letterforge-desktop/` | LetterLoop desktop adapter, its test, UI panel and user doc, kept at their original relative paths | No (needs letterforge-desktop's worker layout) |

Run the engine tests:

```bash
cd contrib/farm
python3 -m unittest discover -s printchain/tests -t .
```

## Provenance

Every file below is a byte-for-byte copy of the source file at the listed commit; this was checked when the files were copied. "Added in" is the commit that first introduced the file in that repo. The sha256 column shows the first 16 hex characters of the LF-encoded file.

Source commits:

- Artemis-AD/Aussie-Manage `master` at `9d09906bc6fdcd5f98cf65579de9b9d1ba95e732` (2026-12-07)
- Artemis-AD/letterforge-desktop `main` at `160aea24bc76c5db65f618ec3d44e77056b88cae` (2026-12-08)

| File here | Source repo | Source path | At commit | Added in | sha256 (16) |
| --- | --- | --- | --- | --- | --- |
| `printchain/__init__.py` | Artemis-AD/Aussie-Manage | `selfquote/python/printchain/__init__.py` | `9d09906bc6fd` | `51296ab` | `a40ee120f87ec00f` |
| `printchain/__main__.py` | Artemis-AD/Aussie-Manage | `selfquote/python/printchain/__main__.py` | `9d09906bc6fd` | `51296ab` | `5f686e8ffc2d551a` |
| `printchain/multi_copy.py` | Artemis-AD/Aussie-Manage | `selfquote/python/printchain/multi_copy.py` | `9d09906bc6fd` | `51296ab` | `e9470e2816589a92` |
| `printchain/tests/__init__.py` | Artemis-AD/Aussie-Manage | `selfquote/python/printchain/tests/__init__.py` | `9d09906bc6fd` | `51296ab` | `116c67de22072753` |
| `printchain/tests/_fixtures.py` | Artemis-AD/Aussie-Manage | `selfquote/python/printchain/tests/_fixtures.py` | `9d09906bc6fd` | `51296ab` | `6f1e6b17f0fb0c67` |
| `printchain/tests/test_multi_copy.py` | Artemis-AD/Aussie-Manage | `selfquote/python/printchain/tests/test_multi_copy.py` | `9d09906bc6fd` | `51296ab` | `0e119ddb88bece05` |
| `printchain/tests/test_playlist.py` | Artemis-AD/Aussie-Manage | `selfquote/python/printchain/tests/test_playlist.py` | `9d09906bc6fd` | `51296ab` | `6b344e440e51c0b7` |
| `printchain/tests/test_studio_multiplate.py` | Artemis-AD/Aussie-Manage | `selfquote/python/printchain/tests/test_studio_multiplate.py` | `9d09906bc6fd` | `51296ab` | `e0ae77c335c2be76` |
| `reference/aussie-manage/printchain.php` | Artemis-AD/Aussie-Manage | `printchain.php` | `9d09906bc6fd` | `8ded496` | `910c551ba3df9c87` |
| `reference/aussie-manage/includes/printchain.php` | Artemis-AD/Aussie-Manage | `includes/printchain.php` | `9d09906bc6fd` | `8ded496` | `aaf15a14f80fe39c` |
| `reference/aussie-manage/tools/printchain/cli.php` | Artemis-AD/Aussie-Manage | `tools/printchain/cli.php` | `9d09906bc6fd` | `51296ab` | `e1b9abe7cb86df7e` |
| `reference/aussie-manage/tests/printchain_engine_test.php` | Artemis-AD/Aussie-Manage | `tests/printchain_engine_test.php` | `9d09906bc6fd` | `51296ab` | `5563700fedeb787f` |
| `reference/aussie-manage/tests/printchain_page_test.php` | Artemis-AD/Aussie-Manage | `tests/printchain_page_test.php` | `9d09906bc6fd` | `8ded496` | `beece7ee18a628c8` |
| `reference/aussie-manage/tests/printchain_service_test.php` | Artemis-AD/Aussie-Manage | `tests/printchain_service_test.php` | `9d09906bc6fd` | `8ded496` | `8af3ff594bff108a` |
| `reference/aussie-manage/tests/fixtures/printchain_engine_stub.php` | Artemis-AD/Aussie-Manage | `tests/fixtures/printchain_engine_stub.php` | `9d09906bc6fd` | `8ded496` | `45014349d3defb75` |
| `gcode/auto-unload/letterloop-auto-unload.gcode` | Artemis-AD/letterforge-desktop | `apps/desktop/src/letterloop/auto-unload.gcode` | `160aea24bc76` | `2d59d6a` | `fc3b59862bfbd880` |
| `reference/letterforge-desktop/packages/geometry/letterloop.py` | Artemis-AD/letterforge-desktop | `packages/geometry/letterloop.py` | `160aea24bc76` | `2d59d6a` | `e35ab32d548a738d` |
| `reference/letterforge-desktop/packages/geometry/tests/test_letterloop.py` | Artemis-AD/letterforge-desktop | `packages/geometry/tests/test_letterloop.py` | `160aea24bc76` | `2d59d6a` | `ca0d88ba52f774c6` |
| `reference/letterforge-desktop/apps/desktop/src/LetterLoopPanel.tsx` | Artemis-AD/letterforge-desktop | `apps/desktop/src/LetterLoopPanel.tsx` | `160aea24bc76` | `2d59d6a` | `613ab8d032a2f167` |
| `reference/letterforge-desktop/docs/LETTERLOOP.md` | Artemis-AD/letterforge-desktop | `docs/LETTERLOOP.md` | `160aea24bc76` | `2d59d6a` | `eb049b46a3528c18` |

The engine in `printchain/` is also present, byte-identical, at `letterforge-desktop` `packages/geometry/printchain/` (added in `2d59d6a`). The Aussie-Manage copy is used as the canonical source because the engine originated there (PR [#109](https://github.com/Artemis-AD/Aussie-Manage/pull/109)); the staff page came from PR [#108](https://github.com/Artemis-AD/Aussie-Manage/pull/108).

`gcode/auto-unload/bambu-common-end-gcode-with-auto-unload.example.gcode` was made for this PR, not copied: it is the `machine_end_gcode` of `engine/resources/profiles/BBL/machine/fdm_bbl_3dp_001_common.json` in this repo, with `letterloop-auto-unload.gcode` inserted after the `M623` timelapse line and before `M400` / `M17 S`.
