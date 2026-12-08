import { useEffect, useState, type MouseEvent } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open } from "@tauri-apps/plugin-dialog";
import { PRICING_URL } from "./entitlements";
import { cancelGeneration, chooseOutputDirectory, hasDesktopHost, invokeErrorMessage, revealLocalPath, startPrintChain } from "./worker";
import unloadGcode from "./letterloop/auto-unload.gcode?raw";

export default function LetterLoopPanel({ ready, unlocked, onBusyChange }: { ready: boolean; unlocked: boolean; onBusyChange: (busy: boolean) => void }) {
  const [error, setError] = useState<string>();
  const [inputPath, setInputPath] = useState("");
  const [outputDirectory, setOutputDirectory] = useState("");
  const [repeats, setRepeats] = useState(1);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [activeRequest, setActiveRequest] = useState<string>();
  const [result, setResult] = useState<{ path: string; loops: number }>();
  const [message, setMessage] = useState("");
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  async function action(task: () => Promise<void>) {
    setError(undefined);
    try { await task(); } catch (cause) { setError(invokeErrorMessage(cause, "LetterLoop could not complete this action.")); }
  }
  async function copyCode(code: string, label: string) {
    await navigator.clipboard.writeText(code);
    setMessage(`${label} copied. Insert it into your existing End G-code before final parking and motor shutdown.`);
  }
  async function convert() {
    if (!ready || !unlocked || busy || !confirmed || !hasDesktopHost()) return;
    setBusy(true); setActiveRequest(undefined); setResult(undefined); setError(undefined); setMessage("Preparing print chain…");
    const requestId = crypto.randomUUID();
    try {
      await startPrintChain({ protocolVersion: 1, requestId, command: "printchain", inputPath, outputDirectory, repeats, stage1Confirmed: confirmed }, (event) => {
        if (event.event === "accepted") setActiveRequest(requestId);
        if (event.message) setMessage(event.message);
        if (event.event === "completed") {
          if (typeof event.payload?.path === "string" && typeof event.payload?.loops === "number") {
            setResult({ path: event.payload.path, loops: event.payload.loops });
          } else setError("Conversion returned no output file.");
        }
        if (event.event === "failed") setError(event.message || "Print-chain conversion failed.");
        if (["completed", "failed", "cancelled"].includes(event.event)) setBusy(false);
      });
    } catch (cause) { setBusy(false); setError(invokeErrorMessage(cause, "Print-chain conversion failed.")); }
  }
  function followLink(event: MouseEvent<HTMLAnchorElement>) {
    if (!hasDesktopHost()) return;
    event.preventDefault();
    setError(undefined);
    void openUrl(event.currentTarget.href).catch((cause: unknown) => setError(invokeErrorMessage(cause, "Could not open this link.")));
  }
  const link = (href: string, label: string) => <a href={href} target="_blank" rel="noreferrer" onClick={followLink}>{label}</a>;

  return (
    <section className="jobs-page letterloop-page" aria-label="LetterLoop" data-letterloop-access={!ready ? "checking" : unlocked ? "pro" : "upsell"}>
      <article className="panel">
        <h2>LetterLoop</h2>
        {!ready ? <p role="status">Checking your Pro access…</p> : !unlocked ? <>
          <p>LetterLoop is the Pro workspace for repeat printing with FarmLoop Stage 1.</p>
          {link(PRICING_URL, "View Pro plans")}
        </> : <>
          <div className="letterloop-layout">
            <section className="letterloop-functions" aria-labelledby="letterloop-functions-title">
              <h3 id="letterloop-functions-title">Functions</h3>
              <p className="hint">Prepare your auto-unload preset, then create a print chain from your sliced file.</p>
          <details className="letterloop-code"><summary>Auto-unload block</summary><button type="button" onClick={() => void action(() => copyCode(unloadGcode, "Auto-unload block"))}>Copy auto-unload G-code</button><textarea aria-label="Auto-unload End G-code" value={unloadGcode} readOnly spellCheck={false} rows={14} onFocus={(event) => event.currentTarget.select()} /></details>
              <h4>Create a print chain</h4>
          {!hasDesktopHost() && <p className="warning">Open the desktop app to convert local files.</p>}
          <fieldset disabled={busy || !hasDesktopHost()} className="letterloop-fields">
            <label className="field"><span>Plate-sliced .gcode.3mf</span><input value={inputPath} onChange={(event) => { setInputPath(event.target.value); setConfirmed(false); setResult(undefined); }} /></label>
            <button type="button" onClick={() => void action(async () => { const selected = await open({ multiple: false, filters: [{ name: "Bambu sliced plate", extensions: ["3mf"] }] }); if (selected) { setInputPath(selected); setConfirmed(false); setResult(undefined); } })}>Choose sliced file</button>
            <label className="field"><span>Output folder</span><input value={outputDirectory} onChange={(event) => setOutputDirectory(event.target.value)} /></label>
            <button type="button" onClick={() => void action(async () => { const selected = await chooseOutputDirectory(); if (selected) setOutputDirectory(selected); })}>Choose output folder</button>
            <label className="field"><span>Plate / sequence repeats</span><input type="number" min={1} max={99} step={1} value={repeats} onChange={(event) => setRepeats(Number(event.target.value))} /></label>
            <label className="letterloop-confirm"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /><span>This file was sliced with auto unload in my End G-code, and I have tested that the plate clears.</span></label>
            <button type="button" className="primary" disabled={!confirmed || !inputPath.toLowerCase().endsWith(".gcode.3mf") || !outputDirectory.trim() || !Number.isInteger(repeats) || repeats < 1 || repeats > 99} onClick={() => void convert()}>Create print chain</button>
          </fieldset>
          {busy && <button type="button" disabled={!activeRequest} onClick={() => void action(() => cancelGeneration(activeRequest))}>Cancel conversion</button>}
          {result && <div><p>Saved {result.loops} loops: <code>{result.path}</code></p><button type="button" onClick={() => void action(() => revealLocalPath(result.path))}>Show in folder</button></div>}
              {message && <p className="letterloop-status" role="status">{message}</p>}
              {error && <p role="alert" className="warning">{error}</p>}
            </section>
            <aside className="letterloop-instructions" aria-labelledby="letterloop-instructions-title">
              <h3 id="letterloop-instructions-title">Instructions</h3>
          <p>Set up FarmLoop Stage 1 to release finished letters between prints.</p>
          <h4>Install FarmLoop Stage 1</h4>
          <ol className="letterloop-steps">
            <li><strong>Get the matching parts.</strong> Open {link("https://makerworld.com/en/@3DFarmers", "3D Farmers on MakerWorld")} and choose the Stage 1 model for your exact printer. Follow that model’s materials, print settings and hardware list.</li>
            <li><strong>Fit the printed hardware.</strong> Follow the matching {link("https://www.youtube.com/@3DFarmers", "3D Farmers installation video")}. Check the pusher, plate and travel clearances before running the printer.</li>
            <li><strong>Add auto unload.</strong> Copy the block below into your existing End G-code after filament retraction/unload and before final parking, motor-current reduction or motor shutdown. Keep your existing Start G-code and the rest of your End G-code.</li>
            <li><strong>Run a supervised test.</strong> Follow the supplier’s test video and confirm the part releases and the plate clears before repeating a print. Keep the original printer preset for ordinary printing.</li>
          </ol>
          <p className="hint">Check hardware support and installation requirements in the {link("https://help.3d-farmers.com/getting-started/compatibility/", "FarmLoop compatibility guide")} or {link("https://www.skool.com/3dfarmers", "FarmLoop community")}. Use the Stage 1 instructions for your hardware.</p>
          <h4>Auto-unload End G-code</h4>
          <p>Insert this block once into your own End G-code; keep your existing retraction, filament unload, cooling and shutdown routines. Save the preset, re-slice and export the plate sliced file.</p>
          <p>The block cools the bed, bends the plate and sweeps the finished parts away. Sweep height is clamped to at least <strong>5 mm</strong>. Check the fixed travel range (X30–220, Y0–250, Z200–235 mm) against your hardware before use. Your slicer must support <code>max_layer_z</code> and <code>max()</code> expressions.</p>
          <h4>Print chains</h4>
          <p>Export from Bambu Studio using File → Export → Export plate sliced file. Single plates repeat 1–99 times; multi-plate files run in plate order and repeat the whole sequence. Filament and machine settings must match across plates; AMS remapping is not supported.</p>
          <p className="hint">LetterLoop preserves your existing Start/End G-code and AMS metadata. It does not insert ejection moves. Slice with your tested FarmLoop preset first.</p>
            </aside>
          </div>
        </>}
      </article>
    </section>
  );
}
