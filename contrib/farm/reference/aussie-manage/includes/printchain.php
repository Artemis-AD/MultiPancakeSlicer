<?php

/**
 * Staff PrintChain UI helper.
 *
 * Upload / download / error surfacing only. Conversion is Mike 2's engine
 * (PR 109): require tools/printchain/cli.php and call
 * printchain_engine_convert(). Do not reimplement the Python package.
 *
 * Contract (tools/printchain/cli.php):
 *
 *   function printchain_engine_convert(string $inputPath, string $outputPath, array $options): array
 *
 *   $options:
 *     repeats: int 1–99 (single plate × N; multi-plate auto-detect is the engine's job)
 *     source_name: original upload filename
 *
 *   Success:
 *     ['ok' => true, 'output_path' => string, 'download_name' => 'PC_….gcode.3mf']
 *
 *   Failure (no opaque 500 — staff must see this text):
 *     ['ok' => false, 'error' => 'EngineError', 'message' => 'filament mismatch …']
 *     or throw; the message is shown on the page.
 */

class PrintchainUserException extends RuntimeException
{
}

function printchain_engine_cli_path(): string
{
    $fromEnv = getenv('PRINTCHAIN_ENGINE_CLI');
    if (is_string($fromEnv) && $fromEnv !== '') {
        return $fromEnv;
    }

    return dirname(__DIR__) . '/tools/printchain/cli.php';
}

function printchain_engine_available(): bool
{
    $path = printchain_engine_cli_path();
    return is_file($path) && is_readable($path);
}

function printchain_engine_missing_message(): string
{
    return 'PrintChain engine is not installed. Conversion lives in tools/printchain/cli.php (Mike 2).';
}

function printchain_unexpected_failure_message(): string
{
    return 'PrintChain could not convert this file. Please try again, or contact IT if this keeps happening.';
}

function printchain_is_gcode_3mf(string $name): bool
{
    return (bool) preg_match('/\.gcode\.3mf$/i', $name);
}

function printchain_normalize_repeats($raw): ?int
{
    if (is_int($raw)) {
        $value = $raw;
    } else {
        $raw = trim((string) $raw);
        if ($raw === '' || !preg_match('/^[0-9]+$/', $raw)) {
            return null;
        }
        $value = (int) $raw;
    }
    if ($value < 1 || $value > 99) {
        return null;
    }
    return $value;
}

function printchain_safe_stem(string $name): string
{
    $stem = (string) pathinfo($name, PATHINFO_FILENAME);
    $stem = (string) preg_replace('/\.gcode$/i', '', $stem);
    $stem = (string) preg_replace('/[^a-zA-Z0-9._-]+/', '_', $stem);
    $stem = trim($stem, '._-');
    return $stem !== '' ? $stem : 'print';
}

function printchain_download_name(string $fromEngine, string $sourceName): string
{
    $fromEngine = trim(str_replace(['\\', '/'], '', $fromEngine));
    if (
        $fromEngine !== ''
        && strncmp($fromEngine, 'PC_', 3) === 0
        && (bool) preg_match('/\.gcode\.3mf$/i', $fromEngine)
        && (bool) preg_match('/^PC_[A-Za-z0-9._-]+\.gcode\.3mf$/', $fromEngine)
    ) {
        return $fromEngine;
    }

    return 'PC_' . printchain_safe_stem($sourceName) . '.gcode.3mf';
}

/**
 * Writable dest for PrintChain uploads + converted files.
 * Same order as Artwork Cleanup / Element Size Report.
 *
 * @return string[]
 */
function printchain_dest_candidates(): array
{
    $candidates = [];

    $uploadTmp = getenv('UPLOAD_TMP');
    if (is_string($uploadTmp) && $uploadTmp !== '') {
        $candidates[] = rtrim(str_replace('\\', '/', $uploadTmp), '/') . '/printchain';
    }

    $volume = getenv('RAILWAY_VOLUME_MOUNT_PATH');
    if (is_string($volume) && $volume !== '') {
        $candidates[] = rtrim(str_replace('\\', '/', $volume), '/') . '/printchain';
    }

    $appRoot = str_replace('\\', '/', dirname(__DIR__));
    $candidates[] = rtrim($appRoot, '/') . '/uploads/printchain';

    $sys = sys_get_temp_dir();
    if (is_string($sys) && $sys !== '') {
        $candidates[] = rtrim(str_replace('\\', '/', $sys), '/') . '/printchain';
    }

    $candidates[] = '/tmp/printchain';

    $normalized = [];
    foreach ($candidates as $dir) {
        $dir = rtrim(str_replace('\\', '/', (string) $dir), '/');
        if ($dir !== '') {
            $normalized[] = $dir;
        }
    }

    return array_values(array_unique($normalized));
}

function printchain_ensure_dir(string $dir): bool
{
    $dir = rtrim(str_replace('\\', '/', $dir), '/');
    if ($dir === '') {
        return false;
    }
    if (!is_dir($dir)) {
        @mkdir($dir, 0775, true);
    }
    if (is_dir($dir) && is_writable($dir)) {
        return true;
    }
    if (is_dir($dir)) {
        @chmod($dir, 0777);
        return is_writable($dir);
    }
    return false;
}

function printchain_dir(): string
{
    foreach (printchain_dest_candidates() as $dir) {
        if (printchain_ensure_dir($dir)) {
            return $dir;
        }
    }

    throw new RuntimeException(
        'No writable PrintChain directory found (UPLOAD_TMP, Railway volume, uploads/, sys_get_temp_dir(), /tmp)'
    );
}

function printchain_path_in_dest(string $path): bool
{
    $real = realpath($path);
    if ($real === false || !is_file($real)) {
        return false;
    }
    foreach (printchain_dest_candidates() as $dir) {
        $dirReal = is_dir($dir) ? realpath($dir) : false;
        if ($dirReal === false) {
            continue;
        }
        $prefix = $dirReal . DIRECTORY_SEPARATOR;
        if (strncmp($real, $prefix, strlen($prefix)) === 0) {
            return true;
        }
    }
    return false;
}

function printchain_user_facing_engine_message(Throwable $e): string
{
    $message = trim($e->getMessage());
    return $message !== '' ? $message : printchain_unexpected_failure_message();
}

function printchain_format_engine_error($error, $message): string
{
    $message = trim((string) $message);
    $error = trim((string) $error);
    if ($message !== '') {
        return $message;
    }
    if ($error !== '') {
        return $error;
    }
    return 'PrintChain conversion failed.';
}

/**
 * @param array<string, mixed> $options
 * @return array{path: string, download_name: string}
 */
function printchain_invoke_engine(string $inputPath, string $outputPath, array $options): array
{
    if (!printchain_engine_available()) {
        throw new PrintchainUserException(printchain_engine_missing_message());
    }

    $cli = printchain_engine_cli_path();
    require_once $cli;
    if (!function_exists('printchain_engine_convert')) {
        throw new PrintchainUserException(
            'PrintChain engine is installed but does not define printchain_engine_convert().'
        );
    }

    try {
        $result = printchain_engine_convert($inputPath, $outputPath, $options);
    } catch (PrintchainUserException $e) {
        throw $e;
    } catch (Throwable $e) {
        throw new PrintchainUserException(printchain_user_facing_engine_message($e), 0, $e);
    }

    if (!is_array($result)) {
        throw new PrintchainUserException('PrintChain engine returned an unexpected result.');
    }

    if (empty($result['ok'])) {
        throw new PrintchainUserException(printchain_format_engine_error(
            $result['error'] ?? '',
            $result['message'] ?? ''
        ));
    }

    $path = (string) ($result['output_path'] ?? $outputPath);
    $real = realpath($path);
    if ($real === false || !is_file($real) || !is_readable($real) || !printchain_path_in_dest($real)) {
        throw new PrintchainUserException('PrintChain engine did not write an output file.');
    }

    return [
        'path' => $real,
        'download_name' => printchain_download_name(
            (string) ($result['download_name'] ?? ''),
            (string) ($options['source_name'] ?? 'print')
        ),
    ];
}

/**
 * @return array{path: string, name: string}
 */
function printchain_store_file(string $sourcePath, string $originalName, bool $fromUpload): array
{
    if (!printchain_is_gcode_3mf($originalName)) {
        throw new PrintchainUserException('Please upload a plate-sliced Bambu .gcode.3mf file.');
    }
    if ($sourcePath === '' || !is_file($sourcePath) || !is_readable($sourcePath)) {
        throw new PrintchainUserException('Please upload a plate-sliced Bambu .gcode.3mf file.');
    }

    $dest = printchain_dir()
        . '/' . date('YmdHis') . '_' . bin2hex(random_bytes(4)) . '_'
        . printchain_safe_stem($originalName) . '.gcode.3mf';

    $moved = $fromUpload ? @move_uploaded_file($sourcePath, $dest) : @copy($sourcePath, $dest);
    if (!$moved || !is_file($dest)) {
        throw new PrintchainUserException('Could not keep the uploaded .gcode.3mf file.');
    }

    return [
        'path' => $dest,
        'name' => basename($originalName),
    ];
}

/**
 * @return array{path: string, download_name: string}
 */
function printchain_convert_file(string $sourcePath, string $sourceName, int $repeats, bool $fromUpload = false): array
{
    if (!printchain_engine_available()) {
        throw new PrintchainUserException(printchain_engine_missing_message());
    }
    if (printchain_normalize_repeats($repeats) === null) {
        throw new PrintchainUserException('Repeats must be a whole number between 1 and 99.');
    }

    $stored = printchain_store_file($sourcePath, $sourceName, $fromUpload);
    $outPath = printchain_dir()
        . '/' . date('YmdHis') . '_' . bin2hex(random_bytes(4))
        . '_PC_' . printchain_safe_stem($stored['name']) . '.gcode.3mf';

    try {
        return printchain_invoke_engine($stored['path'], $outPath, [
            'repeats' => $repeats,
            'source_name' => $stored['name'],
        ]);
    } finally {
        if (is_file($stored['path'])) {
            @unlink($stored['path']);
        }
    }
}

/**
 * @param array<string, mixed>|null $uploaded
 * @param array<string, mixed> $post
 * @return array{path: string, download_name: string}
 */
function printchain_convert_upload(?array $uploaded, array $post): array
{
    $repeats = printchain_normalize_repeats($post['repeats'] ?? '1');
    if ($repeats === null) {
        throw new PrintchainUserException('Repeats must be a whole number between 1 and 99.');
    }

    $error = (int) ($uploaded['error'] ?? UPLOAD_ERR_NO_FILE);
    $tmp = (string) ($uploaded['tmp_name'] ?? '');
    $name = (string) ($uploaded['name'] ?? '');
    if ($uploaded === null || $error !== UPLOAD_ERR_OK || $tmp === '') {
        throw new PrintchainUserException('Please upload a plate-sliced Bambu .gcode.3mf file.');
    }

    return printchain_convert_file($tmp, $name !== '' ? $name : 'plate.gcode.3mf', $repeats, true);
}

function printchain_stream_download(string $abs, string $downloadName): void
{
    $real = realpath($abs);
    if ($real === false || !is_file($real) || !is_readable($real) || !printchain_path_in_dest($real)) {
        throw new PrintchainUserException('The converted file is no longer available.');
    }

    $safeName = printchain_download_name($downloadName, $downloadName);
    header('Content-Type: application/octet-stream');
    header('Content-Disposition: attachment; filename="' . str_replace('"', '', $safeName) . '"');
    header('Content-Length: ' . (string) filesize($real));
    readfile($real);
}
