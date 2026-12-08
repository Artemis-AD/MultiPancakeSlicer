<?php

declare(strict_types=1);

/**
 * Static smoke checks for the staff PrintChain page and Tools navigation.
 *
 * Run: php tests/printchain_page_test.php
 */

function printchain_page_assert(string $name, bool $condition): void
{
    if (!$condition) {
        throw new RuntimeException($name . ' failed');
    }
}

$root = dirname(__DIR__);
$pagePath = $root . '/printchain.php';
$headerPath = $root . '/includes/header.php';
$helperPath = $root . '/includes/printchain.php';
$enginePath = $root . '/tools/printchain/cli.php';
$customerNav = $root . '/customer_portal_nav.php';
$iqBuilder = $root . '/selfquote/quote_builder.php';
$iqAdmin = $root . '/selfquote/admin_quote_builder.php';

printchain_page_assert('page exists', is_file($pagePath));
printchain_page_assert('staff helper exists', is_file($helperPath));
printchain_page_assert('real engine helper is present', is_file($enginePath));
$engine = (string) file_get_contents($enginePath);
printchain_page_assert(
    'engine helper defines printchain_engine_convert',
    strpos($engine, 'function printchain_engine_convert(') !== false
);
printchain_page_assert(
    'engine helper is PR 109 contract not a second UI wrapper',
    strpos($engine, 'function printchain_dest_candidates') === false
        && strpos($engine, 'function printchain_convert_upload') === false
);

$page = (string) file_get_contents($pagePath);
$header = (string) file_get_contents($headerPath);
$helper = (string) file_get_contents($helperPath);
$portal = (string) file_get_contents($customerNav);
$builder = (string) file_get_contents($iqBuilder);
$adminBuilder = (string) file_get_contents($iqAdmin);

printchain_page_assert('staff login required', strpos($page, 'is_logged_in()') !== false);
printchain_page_assert('no extra permission gate', strpos($page, 'has_permission') === false);
printchain_page_assert('page title is PrintChain', strpos($page, "page_title = 'PrintChain'") !== false);
printchain_page_assert('uses staff helper', strpos($page, 'printchain.php') !== false);
printchain_page_assert('upload form', strpos($page, 'enctype="multipart/form-data"') !== false);
printchain_page_assert('accepts gcode.3mf', strpos($page, '.gcode.3mf') !== false);
printchain_page_assert('file input name', strpos($page, 'name="gcode_file"') !== false);
printchain_page_assert('optional repeats', strpos($page, 'name="repeats"') !== false);
printchain_page_assert('convert action', strpos($page, 'name="convert_printchain"') !== false);
printchain_page_assert(
    'Convert enablement follows helper presence',
    strpos($page, 'printchain_engine_available()') !== false
        && strpos($page, '!$engineReady ? \'disabled\'') !== false
);
printchain_page_assert(
    'streams download after convert',
    strpos($page, 'printchain_stream_download') !== false
);
printchain_page_assert(
    'surfaces PrintchainUserException text',
    strpos($page, 'PrintchainUserException') !== false
);
printchain_page_assert(
    'generate is wrapped so failure is an error page not 500',
    strpos($page, 'catch (Throwable') !== false
);
printchain_page_assert(
    'timeout aligned with other staff long jobs',
    strpos($page, 'set_time_limit(330)') !== false
);
printchain_page_assert(
    'does not create quotes',
    strpos($page, 'createRequestInCart') === false
);
printchain_page_assert(
    'does not send Rebased jobs',
    strpos($page, 'send_to_rebased') === false
);

printchain_page_assert(
    'helper documents Mike 2 engine contract',
    strpos($helper, 'printchain_engine_convert') !== false
        && strpos($helper, 'tools/printchain/cli.php') !== false
);
printchain_page_assert(
    'helper does not implement FarmLoop concat engine',
    strpos($helper, 'build_multicopy') === false
        && strpos($helper, 'G4 S2') === false
        && strpos($helper, 'Metadata/plate_1.gcode') === false
);
printchain_page_assert(
    'download prefix is PC_',
    strpos($helper, 'PC_') !== false
);
printchain_page_assert(
    'engine-missing message is staff-visible',
    strpos($helper, 'engine is not installed') !== false
        || strpos($helper, 'PrintChain engine is not installed') !== false
);

$reportAt = strpos($header, '>Element Size Report<');
$printchainAt = strpos($header, '>PrintChain<');
$dividerAt = strpos($header, '<li><hr class="dropdown-divider"></li>', (int) $reportAt);
printchain_page_assert('Element Size Report nav kept', $reportAt !== false);
printchain_page_assert('PrintChain nav found', $printchainAt !== false);
printchain_page_assert(
    'PrintChain immediately after Element Size Report',
    $reportAt < $printchainAt && $printchainAt < $dividerAt
);
printchain_page_assert(
    'Tools active on PrintChain',
    strpos($header, "strpos(\$_SERVER['PHP_SELF'], 'printchain.php')") !== false
);
printchain_page_assert(
    'nav href points at printchain.php',
    strpos($header, 'printchain.php') !== false
);

printchain_page_assert(
    'customer portal nav has no PrintChain',
    stripos($portal, 'printchain') === false && stripos($portal, 'PrintChain') === false
);
printchain_page_assert(
    'customer Instant Quote has no PrintChain',
    stripos($builder, 'printchain') === false && stripos($builder, 'PrintChain') === false
);
printchain_page_assert(
    'admin Instant Quote has no PrintChain',
    stripos($adminBuilder, 'printchain') === false && stripos($adminBuilder, 'PrintChain') === false
);

echo "printchain_page_test.php: OK\n";
