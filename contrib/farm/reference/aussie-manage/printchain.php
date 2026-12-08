<?php
/**
 * PrintChain
 * Staff tool: upload a plate-sliced Bambu .gcode.3mf and download sequential PC_*.gcode.3mf.
 */

require_once 'config.php';
require_once __DIR__ . '/includes/printchain.php';

if (!is_logged_in()) {
    redirect('login.php');
}

$page_title = 'PrintChain';
$staffUserId = (int) ($_SESSION['user_id'] ?? 0);
$convertError = null;
$engineReady = printchain_engine_available();
$formRepeats = (string) ($_POST['repeats'] ?? '1');

if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_POST['convert_printchain'])) {
    @set_time_limit(330);
    try {
        $result = printchain_convert_upload($_FILES['gcode_file'] ?? null, $_POST);
        if (function_exists('log_activity')) {
            log_activity('printchain', 'Converted PrintChain file', $staffUserId);
        }
        printchain_stream_download($result['path'], $result['download_name']);
        if (is_file($result['path'])) {
            @unlink($result['path']);
        }
        exit;
    } catch (PrintchainUserException $e) {
        $convertError = $e->getMessage();
    } catch (Throwable $e) {
        error_log('PrintChain convert: ' . $e->getMessage());
        $convertError = printchain_unexpected_failure_message();
    }
    $formRepeats = (string) ($_POST['repeats'] ?? $formRepeats);
}

require_once 'includes/header.php';
?>

<div class="container-fluid mt-4">
    <div class="d-flex justify-content-between align-items-center mb-4">
        <div>
            <h1><i class="bi bi-printer"></i> PrintChain</h1>
            <p class="text-muted mb-0">
                Staff farm tool. Upload one plate-sliced Bambu <code>.gcode.3mf</code>
                and download sequential <code>PC_*.gcode.3mf</code>.
                Multi-plate files become one playlist. Single plates can be repeated.
                No quotes or Instant Quote pricing.
            </p>
        </div>
    </div>

    <?php if ($convertError !== null): ?>
        <div class="alert alert-danger">
            <i class="bi bi-exclamation-triangle-fill me-2"></i>
            <?= htmlspecialchars($convertError) ?>
        </div>
    <?php endif; ?>

    <?php if (!$engineReady): ?>
        <div class="alert alert-warning">
            <strong>PrintChain engine is not installed.</strong>
            <?= htmlspecialchars(printchain_engine_missing_message()) ?>
        </div>
    <?php endif; ?>

    <div class="row g-4">
        <div class="col-xl-5">
            <div class="card shadow-sm">
                <div class="card-header bg-primary text-white">
                    <h5 class="mb-0"><i class="bi bi-upload me-2"></i>Convert plate file</h5>
                </div>
                <div class="card-body">
                    <form method="POST" enctype="multipart/form-data">
                        <div class="mb-3">
                            <label for="gcode_file" class="form-label">Plate-sliced <code>.gcode.3mf</code></label>
                            <input type="file" class="form-control" id="gcode_file" name="gcode_file"
                                   accept=".gcode.3mf,application/vnd.ms-package.3dmanufacturing-3dmodel+xml"
                                   <?= !$engineReady ? 'disabled' : '' ?> required>
                            <div class="form-text">
                                Bambu Studio: File → Export → Export plate sliced file.
                                Project <code>.3mf</code> files are not accepted.
                            </div>
                        </div>

                        <div class="mb-3">
                            <label for="repeats" class="form-label">Single-plate repeats</label>
                            <input type="number" class="form-control" id="repeats" name="repeats"
                                   value="<?= htmlspecialchars($formRepeats) ?>"
                                   min="1" max="99" step="1"
                                   <?= !$engineReady ? 'disabled' : '' ?>>
                            <div class="form-text">
                                Used when the file is a single plate. Multi-plate files are auto-detected
                                and concatenated in plate order; repeats stay 1 unless you need extra loops.
                            </div>
                        </div>

                        <button class="btn btn-primary w-100" type="submit" name="convert_printchain"
                                <?= !$engineReady ? 'disabled' : '' ?>>
                            <i class="bi bi-download me-2"></i>Convert and download
                        </button>
                    </form>
                </div>
            </div>
        </div>

        <div class="col-xl-7">
            <div class="card shadow-sm">
                <div class="card-header bg-dark text-white">
                    <h5 class="mb-0"><i class="bi bi-info-circle me-2"></i>What this does</h5>
                </div>
                <div class="card-body">
                    <ul class="mb-0">
                        <li>Studio multi-plate (<code>plate_1</code> … <code>N</code> in one file) → one sequential <code>PC_*.gcode.3mf</code>.</li>
                        <li>Optional: single plate × N repeats.</li>
                        <li>The engine (Mike 2) keeps AMS metadata intact and writes FarmLoop-style LOOP markers.</li>
                        <li>EngineError and filament-mismatch text show on this page — not a blank 500.</li>
                    </ul>
                </div>
            </div>
        </div>
    </div>
</div>

<?php require_once 'includes/footer.php'; ?>
