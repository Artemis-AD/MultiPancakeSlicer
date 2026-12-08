<?php

declare(strict_types=1);

/**
 * Mike 2 PrintChain engine helper — PR 108 contract.
 *
 * Run: php tests/printchain_engine_test.php
 */

require_once dirname(__DIR__) . '/tools/printchain/cli.php';

function pc_eng_assert(string $name, bool $condition, string $detail = ''): void
{
    if (!$condition) {
        throw new RuntimeException($name . ' failed' . ($detail !== '' ? ': ' . $detail : ''));
    }
    echo "OK: {$name}\n";
}

function pc_eng_assert_same($expected, $actual, string $name): void
{
    if ($expected === $actual) {
        echo "OK: {$name}\n";
        return;
    }
    throw new RuntimeException(
        $name . ' failed: expected ' . var_export($expected, true)
            . ' got ' . var_export($actual, true)
    );
}

$root = dirname(__DIR__);

pc_eng_assert('engine helper exists', is_file($root . '/tools/printchain/cli.php'));
pc_eng_assert('function is printchain_engine_convert', function_exists('printchain_engine_convert'));
pc_eng_assert(
    'does not define UI dest helpers (PR 108 owns those names)',
    !function_exists('printchain_dest_candidates')
);

pc_eng_assert_same('PC_letters.gcode.3mf', printchain_engine_download_name('letters.gcode.3mf'), 'PC_ from source_name');
pc_eng_assert_same('PC_job.gcode.3mf', printchain_engine_download_name('PC_job.gcode.3mf'), 'keeps existing PC_');
pc_eng_assert_same('PC_weird_name.gcode.3mf', printchain_engine_download_name('../weird name!!'), 'strips unsafe chars');
pc_eng_assert_same(1, printchain_engine_normalize_repeats(null), 'repeats default');
pc_eng_assert_same(4, printchain_engine_normalize_repeats('4'), 'repeats 4');
pc_eng_assert_same(1, printchain_engine_normalize_repeats(0), 'repeats 0 becomes 1');

pc_eng_assert_same('filament mismatch', printchain_engine_strip_error_prefix('ERROR: filament mismatch'), 'strip ERROR:');

$missing = printchain_engine_convert('/no/such/printchain.gcode.3mf', '/tmp/pc-missing-out.gcode.3mf', [
    'repeats' => 1,
    'source_name' => 'job.gcode.3mf',
]);
pc_eng_assert('missing input is not ok', empty($missing['ok']));
pc_eng_assert_same('EngineError', (string) ($missing['error'] ?? ''), 'missing input error key');
pc_eng_assert('missing input has message', trim((string) ($missing['message'] ?? '')) !== '');

$src = (string) file_get_contents($root . '/tools/printchain/cli.php');
pc_eng_assert('uses manage_find_python', strpos($src, 'manage_find_python') !== false);
pc_eng_assert('stdlib python (no fitz/numpy required)', strpos($src, 'manage_find_python([])') !== false);
pc_eng_assert('invokes python -m printchain', strpos($src, '-m printchain') !== false);
pc_eng_assert('auto-detects studio-multiplate', strpos($src, 'studio-multiplate') !== false);
pc_eng_assert('branding is PrintChain not FarmLoop', stripos($src, 'FarmLoop') === false);
pc_eng_assert('PYTHONPATH is selfquote/python', strpos($src, 'selfquote/python') !== false);

$work = sys_get_temp_dir() . '/pc-engine-' . bin2hex(random_bytes(4));
pc_eng_assert('work dir', mkdir($work, 0775, true));

$builder = <<<'PY'
import hashlib, sys, zipfile
from pathlib import Path
out = Path(sys.argv[1])
plates = int(sys.argv[2])
cfg = (
    "; CONFIG_BLOCK_START\n"
    "; filament_type = PLA\n"
    "; filament_colour = #00AE42\n"
    "; filament_settings_id = Generic PLA\n"
    "; filament_map = 1\n"
    "; nozzle_diameter = 0.4\n"
    "; printer_model = Bambu Lab X1 Carbon\n"
    "; CONFIG_BLOCK_END\n"
)
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("[Content_Types].xml", b"<Types/>")
    zf.writestr("Metadata/keep.bin", b"KEEP")
    for i in range(1, plates + 1):
        body = f"; HEADER\n; filament: {i}\n{cfg}G1 X{i} ;P{i}\n".encode()
        name = f"Metadata/plate_{i}.gcode"
        zf.writestr(name, body)
        zf.writestr(name + ".md5", hashlib.md5(body).hexdigest().encode())
        zf.writestr(f"Metadata/plate_{i}.json", b"{}")
print(out)
PY;

$python = trim((string) shell_exec('command -v python3'));
if ($python !== '') {
    $single = $work . '/single.gcode.3mf';
    $cmd = escapeshellarg($python) . ' -c ' . escapeshellarg($builder)
        . ' ' . escapeshellarg($single) . ' 1';
    exec($cmd, $built, $buildCode);
    pc_eng_assert('fixture single built', $buildCode === 0 && is_file($single));

    $outSingle = $work . '/PC_single.gcode.3mf';
    $result = printchain_engine_convert($single, $outSingle, [
        'repeats' => 2,
        'source_name' => 'LetterA.gcode.3mf',
    ]);
    pc_eng_assert('single convert ok', !empty($result['ok']), (string) ($result['message'] ?? ''));
    pc_eng_assert('single wrote output', is_file((string) $result['output_path']));
    pc_eng_assert_same('PC_LetterA.gcode.3mf', $result['download_name'] ?? '', 'download_name from source_name');

    $gcode = '';
    $zip = new ZipArchive();
    if ($zip->open((string) $result['output_path']) === true) {
        $gcode = (string) $zip->getFromName('Metadata/plate_1.gcode');
        $keep = $zip->getFromName('Metadata/keep.bin');
        $zip->close();
        pc_eng_assert('keep.bin survived', $keep === 'KEEP');
    }
    pc_eng_assert('single used multi-copy loops', strpos($gcode, 'LOOP 1 OF 2') !== false);
    pc_eng_assert('single has G4 bridge', strpos($gcode, 'G4 S2') !== false);

    $multi = $work . '/multi.gcode.3mf';
    exec(
        escapeshellarg($python) . ' -c ' . escapeshellarg($builder)
            . ' ' . escapeshellarg($multi) . ' 2',
        $built2,
        $buildCode2
    );
    pc_eng_assert('fixture multi built', $buildCode2 === 0 && is_file($multi));
    $outMulti = $work . '/PC_multi.gcode.3mf';
    $multiResult = printchain_engine_convert($multi, $outMulti, [
        'repeats' => 2,
        'source_name' => 'StudioJob.gcode.3mf',
    ]);
    pc_eng_assert('multi convert ok', !empty($multiResult['ok']), (string) ($multiResult['message'] ?? ''));
    $zip2 = new ZipArchive();
    $gcode2 = '';
    $names = [];
    if ($zip2->open((string) $multiResult['output_path']) === true) {
        $gcode2 = (string) $zip2->getFromName('Metadata/plate_1.gcode');
        for ($i = 0; $i < $zip2->numFiles; $i++) {
            $names[] = $zip2->getNameIndex($i);
        }
        $zip2->close();
    }
    pc_eng_assert('studio sequence_repeats 2 → 4 loops', strpos($gcode2, 'LOOP 1 OF 4') !== false);
    pc_eng_assert('studio omitted plate_2.gcode', !in_array('Metadata/plate_2.gcode', $names, true));
    pc_eng_assert_same('PC_StudioJob.gcode.3mf', $multiResult['download_name'] ?? '', 'multi download name');
} else {
    echo "SKIP: python3 not on PATH for live convert\n";
}

echo "printchain_engine_test.php: OK\n";
