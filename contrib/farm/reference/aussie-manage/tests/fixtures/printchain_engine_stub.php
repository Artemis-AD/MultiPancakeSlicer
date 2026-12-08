<?php

/**
 * Test-only PrintChain engine stub. Mike 2 owns the real helper at
 * tools/printchain/cli.php — this fixture only exercises the staff wrapper.
 */

function printchain_engine_convert(string $inputPath, string $outputPath, array $options): array
{
    $mode = getenv('PRINTCHAIN_ENGINE_STUB_MODE') ?: 'ok';
    if ($mode === 'engine_error') {
        return [
            'ok' => false,
            'error' => 'EngineError',
            'message' => 'filament mismatch: AMS mapping differs across plates',
        ];
    }
    if ($mode === 'throw') {
        throw new RuntimeException('EngineError: bed type mismatch');
    }

    $payload = is_file($inputPath) ? (string) file_get_contents($inputPath) : '';
    file_put_contents($outputPath, $payload . '-pc');
    $stem = (string) pathinfo((string) ($options['source_name'] ?? 'job'), PATHINFO_FILENAME);
    $stem = preg_replace('/\.gcode$/i', '', $stem);
    $stem = $stem !== '' ? $stem : 'job';

    return [
        'ok' => true,
        'output_path' => $outputPath,
        'download_name' => 'PC_' . $stem . '.gcode.3mf',
        'mode' => ((int) ($options['repeats'] ?? 1) > 1) ? 'single_repeat' : 'auto',
    ];
}
