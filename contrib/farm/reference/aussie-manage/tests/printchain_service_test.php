<?php

declare(strict_types=1);

/**
 * Staff PrintChain wrapper: upload gates, engine contract, error surfacing.
 *
 * Run: php tests/printchain_service_test.php
 */

require_once dirname(__DIR__) . '/includes/printchain.php';

function pc_assert(string $name, bool $condition): void
{
    if (!$condition) {
        throw new RuntimeException($name . ' failed');
    }
}

function pc_assert_same($expected, $actual, string $name): void
{
    if ($expected === $actual) {
        return;
    }
    throw new RuntimeException(
        $name . ' failed: expected ' . var_export($expected, true)
            . ' got ' . var_export($actual, true)
    );
}

function pc_assert_throws(string $name, callable $fn, string $needle): void
{
    try {
        $fn();
    } catch (PrintchainUserException $e) {
        pc_assert($name . ' message', strpos($e->getMessage(), $needle) !== false);
        return;
    } catch (Throwable $e) {
        throw new RuntimeException(
            $name . ' failed: expected PrintchainUserException, got '
                . get_class($e) . ': ' . $e->getMessage()
        );
    }
    throw new RuntimeException($name . ' failed: no exception');
}

pc_assert('gcode.3mf accepted', printchain_is_gcode_3mf('plate.gcode.3mf'));
pc_assert('project 3mf rejected', !printchain_is_gcode_3mf('project.3mf'));
pc_assert('pdf rejected', !printchain_is_gcode_3mf('art.pdf'));

pc_assert_same(1, printchain_normalize_repeats('1'), 'repeats 1');
pc_assert_same(4, printchain_normalize_repeats('4'), 'repeats 4');
pc_assert_same(null, printchain_normalize_repeats('0'), 'repeats 0 rejected');
pc_assert_same(null, printchain_normalize_repeats('100'), 'repeats 100 rejected');
pc_assert_same(null, printchain_normalize_repeats('nope'), 'non-numeric repeats rejected');

pc_assert_same(
    'PC_job.gcode.3mf',
    printchain_download_name('PC_job.gcode.3mf', 'ignored.gcode.3mf'),
    'engine download name kept when PC_ prefixed'
);
pc_assert_same(
    'PC_letters.gcode.3mf',
    printchain_download_name('', 'letters.gcode.3mf'),
    'wrapper prefixes PC_ when engine omits name'
);
pc_assert(
    'unsafe engine name is sanitized to PC_ gcode.3mf',
    (bool) preg_match('/^PC_[A-Za-z0-9._-]+\.gcode\.3mf$/', printchain_download_name('../x.gcode.3mf', 'x.gcode.3mf'))
);

$prevCli = getenv('PRINTCHAIN_ENGINE_CLI');
$prevMode = getenv('PRINTCHAIN_ENGINE_STUB_MODE');
$restoreEngine = static function () use ($prevCli, $prevMode): void {
    if ($prevCli === false) {
        putenv('PRINTCHAIN_ENGINE_CLI');
    } else {
        putenv('PRINTCHAIN_ENGINE_CLI=' . $prevCli);
    }
    if ($prevMode === false) {
        putenv('PRINTCHAIN_ENGINE_STUB_MODE');
    } else {
        putenv('PRINTCHAIN_ENGINE_STUB_MODE=' . $prevMode);
    }
};

putenv('PRINTCHAIN_ENGINE_CLI=/tmp/printchain-engine-missing-cli.php');
pc_assert('missing helper is not available', printchain_engine_available() === false);
pc_assert(
    'missing helper copy mentions not installed',
    strpos(printchain_engine_missing_message(), 'not installed') !== false
);
pc_assert_throws(
    'convert without engine',
    static function (): void {
        printchain_convert_file('/tmp/does-not-matter.gcode.3mf', 'job.gcode.3mf', 1, false);
    },
    'not installed'
);

$stub = dirname(__DIR__) . '/tests/fixtures/printchain_engine_stub.php';
putenv('PRINTCHAIN_ENGINE_CLI=' . $stub);
putenv('PRINTCHAIN_ENGINE_STUB_MODE=ok');
pc_assert('stub helper is available', printchain_engine_available());

$work = sys_get_temp_dir() . '/printchain_service_' . bin2hex(random_bytes(4));
pc_assert('temp work dir', mkdir($work, 0775, true));
$src = $work . '/letters.gcode.3mf';
file_put_contents($src, 'plate-gcode');

$result = printchain_convert_file($src, 'letters.gcode.3mf', 2, false);
pc_assert('convert ok writes a file', is_file($result['path']));
pc_assert_same('PC_letters.gcode.3mf', $result['download_name'], 'success download name');
pc_assert(
    'output is not the raw upload',
    (string) file_get_contents($result['path']) === 'plate-gcode-pc'
);
@unlink($result['path']);

putenv('PRINTCHAIN_ENGINE_STUB_MODE=engine_error');
pc_assert_throws(
    'EngineError array is surfaced',
    static function () use ($src): void {
        printchain_convert_file($src, 'letters.gcode.3mf', 1, false);
    },
    'filament mismatch'
);

putenv('PRINTCHAIN_ENGINE_STUB_MODE=throw');
pc_assert_throws(
    'thrown EngineError text is surfaced',
    static function () use ($src): void {
        printchain_convert_file($src, 'letters.gcode.3mf', 1, false);
    },
    'bed type mismatch'
);

pc_assert_throws(
    'bad extension',
    static function () use ($src): void {
        printchain_convert_file($src, 'project.3mf', 1, false);
    },
    '.gcode.3mf'
);

$candidates = printchain_dest_candidates();
pc_assert('dest candidates is a non-empty list', $candidates !== []);
foreach ($candidates as $candidate) {
    pc_assert(
        'dest candidate is not a cPanel home path',
        strpos($candidate, '/home/aussie3d') === false
    );
    pc_assert(
        'dest candidate uses printchain branding',
        strpos($candidate, 'printchain') !== false
    );
}

$helperSrc = (string) file_get_contents(dirname(__DIR__) . '/includes/printchain.php');
pc_assert(
    'wrapper does not concat plate gcode itself',
    strpos($helperSrc, 'build_multicopy') === false
        && strpos($helperSrc, 'LOOP') === false
);

$restoreEngine();
putenv('PRINTCHAIN_ENGINE_CLI');
pc_assert(
    'default helper path is the real tools/printchain/cli.php',
    printchain_engine_cli_path() === dirname(__DIR__) . '/tools/printchain/cli.php'
);
pc_assert(
    'Convert is enabled when the real helper is present',
    printchain_engine_available() === true
);
$realEngine = (string) file_get_contents(dirname(__DIR__) . '/tools/printchain/cli.php');
pc_assert(
    'real helper exports printchain_engine_convert',
    strpos($realEngine, 'function printchain_engine_convert(') !== false
);

@unlink($src);
@rmdir($work);

echo "printchain_service_test.php: OK\n";
