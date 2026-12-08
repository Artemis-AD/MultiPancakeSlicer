<?php
/**
 * PrintChain engine helper for the staff UI (PR 108).
 *
 * Mike 4 calls printchain_engine_convert() from includes/printchain.php.
 * This file must not redefine UI helper names (printchain_dest_candidates, …).
 */

require_once dirname(__DIR__, 2) . '/includes/python_bin.php';

function printchain_engine_python_root(): string
{
    return dirname(__DIR__, 2) . '/selfquote/python';
}

/**
 * PrintChain is stdlib-only — do not require fitz/numpy.
 *
 * @return array{path:string|false, error:?string, missing_modules:string[], version:?string, tried:string[]}
 */
function printchain_engine_find_python(): array
{
    return manage_find_python([]);
}

function printchain_engine_safe_stem(string $name): string
{
    $stem = (string) pathinfo($name, PATHINFO_FILENAME);
    $stem = (string) preg_replace('/\.gcode$/i', '', $stem);
    $stem = (string) preg_replace('/[^a-zA-Z0-9._-]+/', '_', $stem);
    $stem = trim($stem, '._-');
    if ($stem === '') {
        $stem = 'print';
    }
    if (strncmp($stem, 'PC_', 3) !== 0) {
        $stem = 'PC_' . $stem;
    }
    return $stem;
}

function printchain_engine_download_name(string $sourceName): string
{
    return printchain_engine_safe_stem($sourceName) . '.gcode.3mf';
}

function printchain_engine_normalize_repeats($raw): int
{
    if (is_int($raw)) {
        $value = $raw;
    } else {
        $raw = trim((string) $raw);
        if ($raw === '' || !preg_match('/^[0-9]+$/', $raw)) {
            return 1;
        }
        $value = (int) $raw;
    }
    return $value < 1 ? 1 : $value;
}

function printchain_engine_strip_error_prefix(string $message): string
{
    $message = trim($message);
    if (stripos($message, 'ERROR:') === 0) {
        $message = trim(substr($message, 6));
    }
    return $message;
}

function printchain_engine_wrap_command(string $cmd): string
{
    $prefixed = 'PYTHONPATH=' . escapeshellarg(printchain_engine_python_root())
        . ' PYTHONDONTWRITEBYTECODE=1 '
        . $cmd;
    return manage_python_wrap_command($prefixed);
}

/**
 * @return list<string>
 */
function printchain_engine_zip_plate_names(string $inputPath): array
{
    if (!class_exists('ZipArchive')) {
        return [];
    }
    $zip = new ZipArchive();
    if ($zip->open($inputPath) !== true) {
        return [];
    }
    $found = [];
    for ($i = 0; $i < $zip->numFiles; $i++) {
        $name = $zip->getNameIndex($i);
        if (is_string($name) && preg_match('#^Metadata/plate_(\d+)\.gcode$#', $name, $match)) {
            $found[(int) $match[1]] = $name;
        }
    }
    $zip->close();
    ksort($found, SORT_NUMERIC);
    return array_values($found);
}

function printchain_engine_count_plates(string $python, string $inputPath): int
{
    $fromZip = printchain_engine_zip_plate_names($inputPath);
    if ($fromZip !== []) {
        return count($fromZip);
    }

    $code = 'from printchain.multi_copy import list_studio_plates; import sys; print(len(list_studio_plates(sys.argv[1])))';
    $cmd = printchain_engine_wrap_command(
        escapeshellarg($python) . ' -B -c ' . escapeshellarg($code)
            . ' ' . escapeshellarg($inputPath) . ' 2>&1'
    );
    $lines = [];
    $exit = 0;
    @exec($cmd, $lines, $exit);
    if ($exit !== 0) {
        return 0;
    }
    $last = trim((string) end($lines));
    return ctype_digit($last) ? (int) $last : 0;
}

/**
 * Convert a plate-sliced Bambu .gcode.3mf.
 *
 * v1 auto-detect: 2+ Metadata/plate_N.gcode → studio-multiplate (repeats =
 * sequence_repeats); otherwise Phase 1 multi-copy (repeats = N copies).
 *
 * @param array{repeats?:int|string, source_name?:string} $options
 * @return array{ok:bool, output_path?:string, download_name?:string, error?:string, message?:string}
 */
function printchain_engine_convert(string $inputPath, string $outputPath, array $options = []): array
{
    $fail = static function (string $message): array {
        $clean = printchain_engine_strip_error_prefix($message);
        if ($clean === '' || stripos($clean, 'Traceback') !== false) {
            $clean = 'PrintChain could not convert this file.';
        }
        return [
            'ok' => false,
            'error' => 'EngineError',
            'message' => $clean,
        ];
    };

    if ($inputPath === '' || !is_file($inputPath) || !is_readable($inputPath)) {
        return $fail('Please upload a plate-sliced Bambu .gcode.3mf file.');
    }

    $found = printchain_engine_find_python();
    $python = $found['path'];
    if (!is_string($python) || $python === '') {
        $message = is_string($found['error'] ?? null) && $found['error'] !== ''
            ? (string) $found['error']
            : 'PrintChain engine is unavailable (Python).';
        return $fail($message);
    }

    $repeats = printchain_engine_normalize_repeats($options['repeats'] ?? 1);
    $sourceName = (string) ($options['source_name'] ?? basename($inputPath));
    $downloadName = printchain_engine_download_name($sourceName);

    $outDir = dirname($outputPath);
    if ($outDir !== '' && $outDir !== '.' && !is_dir($outDir)) {
        @mkdir($outDir, 0775, true);
    }

    $plateCount = printchain_engine_count_plates($python, $inputPath);
    $cmd = escapeshellarg($python) . ' -B -m printchain';
    if ($plateCount >= 2) {
        $cmd .= ' studio-multiplate -i ' . escapeshellarg($inputPath)
            . ' -o ' . escapeshellarg($outputPath)
            . ' --sequence-repeats ' . escapeshellarg((string) $repeats);
    } else {
        $cmd .= ' --input ' . escapeshellarg($inputPath)
            . ' --n ' . escapeshellarg((string) $repeats)
            . ' --output ' . escapeshellarg($outputPath);
    }

    $lines = [];
    $code = 0;
    @exec(printchain_engine_wrap_command($cmd . ' 2>&1'), $lines, $code);
    $raw = implode("\n", $lines);

    if ($code !== 0) {
        return $fail($raw);
    }

    $written = is_file($outputPath) ? $outputPath : null;
    if ($written === null) {
        for ($i = count($lines) - 1; $i >= 0; $i--) {
            $line = trim((string) $lines[$i]);
            if ($line !== '' && is_file($line)) {
                $written = $line;
                break;
            }
        }
    }
    if ($written === null) {
        return $fail($raw !== '' ? $raw : 'PrintChain engine did not write an output file.');
    }

    $absolute = realpath($written);
    if ($absolute === false) {
        $absolute = $written;
    }

    return [
        'ok' => true,
        'output_path' => $absolute,
        'download_name' => $downloadName,
    ];
}
