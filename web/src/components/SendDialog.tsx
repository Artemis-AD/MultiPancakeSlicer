import { SEP } from '../separator';
import { preprintMaterialChecks } from '../multinozzle/material-checks';
import { useSlicedMapping } from '../multinozzle/sliced-mapping';
import { preprintWarnings } from '../multinozzle/preprint';
import { trayCode, type SendFilament } from '../multinozzle/ams';
import { valueAt } from '../multinozzle/config';
import { nozzleCount } from '../profiles/view';
import { useEffect, useMemo, useReducer, useState, type ReactNode } from 'react';
import { SlotChip } from './SlotChip';
import { Skeleton } from './Skeleton';
import { printerModel } from '../printers/capabilities';
import { Check } from './Check';
import { confirmDialog } from './Ask';
import { Dropdown } from './Dropdown';
import { Modal, ModalBody, ModalFooter, ModalTitle } from './Modal';
import { download, exportFilename, outputKind } from '../actions';
import { activePreviewFile } from '../preview/jump';
import { printerSend, usePrinterSend } from '../flow/transfer';
import { filamentColor } from '../plater/filamentColor';
import { effectiveConfig, getState, toast, useStore } from '../state/store';
import { profileInfo, selectionValues, variantOf } from '../profiles/view';
import { lineRead, loadedLine, tuningFor } from '../catalog/read';
import { ConnectionEditor } from '../printers/ConnectionEditor';
import { materialNote, slotOf } from '../printers/slots';
import { setupOf } from '../printers/device-slots';
import { connectionOf, connectionOutput, KIND_LABEL, presenceStatus, readSendPlan, readTrays, type SendPlanSlot, type Tray } from '../printers/connections';
import { printerCapabilities } from '../printers/capabilities';
import { noticeSend, openDevice, sendOutcome } from '../printers/sendOutcome';
import '../printers/printers.css';
import { slotFilaments } from '../profiles/slots';
import { canSendCopies, sendSequence } from '../plater/plates';

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const errorText = (e: unknown) => sentence(e instanceof Error ? e.message : String(e));
const setupName = (id: string) => profileInfo(getState(), 'machine', id).name || id;
function useFilamentLines(products: string[]) {
  const [, bump] = useReducer((x: number) => x + 1, 0), key = products.join('\n');
  useEffect(() => { const stops = products.filter(Boolean).map((p) => lineRead('filaments', p).subscribe(bump)); return () => stops.forEach((stop) => stop()); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return products.map((p) => p ? loadedLine('filaments', p) : undefined);
}

function closeSend(close: () => void) {
  const { value, context } = printerSend.machine.get();
  const t = context.transfer && (getState().printerConnections.transfers.find((x) => x.id === context.transfer!.id) ?? context.transfer);
  if (t && (value === 'sending' || value === 'sent')) noticeSend(t);
  if (value === 'sent' || value === 'failed') printerSend.reset();
  close();
}

export default function SendDialog({ close: dismiss }: { close: () => void }) {
  const close = () => closeSend(dismiss);
  const plate = useStore((s) => s.printer);
  const choices = useStore((s) => {
    const variant = variantOf(s, s.printer).id;
    return [s.printer, ...s.printerConnections.connections.filter((c) => c.printer && c.printer !== s.printer
      && !!variant && variantOf(s, c.printer).id === variant).map((c) => c.printer)].join('\n');
  }).split('\n');
  const [target, setTarget] = useState(plate);
  const printer = choices.includes(target) ? target : plate;
  const name = useStore(() => setupName(printer));
  const connection = useStore((s) => connectionOf(s.printerConnections, printer));
  const status = useStore((s) => s.printerConnections.status[printer]);
  const [editing, setEditing] = useState(false);
  const title = !connection || editing ? 'Printer connection' : 'Send to printer';
  const live = useStore((s) => s.printerConnections.live);
  const presence = connection && presenceStatus(live, connection, status);
  const head = <>
    <div className="send-target">
      {choices.length > 1
        ? <Dropdown className="combo" value={printer} aria-label="Printer" onValueChange={setTarget} options={choices.map((k) => ({ value: k, label: setupName(k) }))} />
        : <span className="send-target-name">{name}</span>}
      <span className="send-target-state status-text" data-tone={presence?.tone ?? 'offline'}>{presence?.label ?? 'Not connected'}</span>
      {connection && <button type="button" className="btn send-action" onClick={() => setEditing(!editing)}>{editing ? 'Done' : 'Connection'}</button>}
    </div>
    {(!connection || editing) && <ConnectionEditor key={printer} printer={printer} name={name} onSaved={() => setEditing(false)} />}
  </>;
  return (
    <Modal size="m" className="send-dialog" label={title} onClose={close}>
      <ModalTitle title={title} onClose={close} />
      {connection && !editing ? <SendView key={printer} close={close} printer={printer} head={head} edit={() => setEditing(true)} />
        : <ModalBody className="send-body">{head}</ModalBody>}
    </Modal>
  );
}

function SendView({ close, printer, head, edit }: { close: () => void; printer: string; head: ReactNode; edit(): void }) {
  const connection = useStore((s) => connectionOf(s.printerConnections, printer))!;
  const status = useStore((s) => s.printerConnections.status[printer]);
  const [preview] = useState(() => activePreviewFile(getState()));
  const sourceChanged = useStore((s) => activePreviewFile(s) !== preview);
  const jobId = useStore((s) => preview?.id ?? s.job.id);
  const importedName = preview?.file.name.replace(/\.(gco|g)$/i, '.gcode').replace(/(?<!\.gcode)\.3mf$/i, '.gcode.3mf');
  const jobReady = useStore((s) => preview?.ready ?? (s.job.state === 'done' && !s.job.stale));
  const plateIndex = useStore((s) => s.plateIndex);
  const output = useStore((s) => importedName ? /\.3mf$/i.test(importedName) ? 'gcode.3mf' : 'gcode' : outputKind(s));
  const kind = connection.kind, bambu = !preview && kind === 'bambu-lan';
  const fits = preview ? kind === 'bambu-lan' || kind !== 'bambu-connect' && output === 'gcode' : connectionOutput(kind) === output;
  const farm = useStore((s) => !preview && fits && kind !== 'bambu-connect' && s.printer === printer && canSendCopies(s));
  const sequenceKey = useStore((s) => farm && s.printer === printer ? JSON.stringify(sendSequence(s)) : '[]');
  const sequence = useMemo(() => JSON.parse(sequenceKey) as ReturnType<typeof sendSequence>, [sequenceKey]);
  const [allPlates, setAllPlates] = useState(false);
  const [copies, setCopies] = useState('1');
  const [attempt, setAttempt] = useState<{ job: string; repeats: number; sequence: string | null }>();
  const count = Number(copies), plateCount = allPlates ? sequence.length : 1;
  const maxCopies = Math.floor(99 / Math.max(1, plateCount));
  const wantsChain = allPlates || count > 1;
  const invalidCopies = !/^\d+$/.test(copies) || count < 1 || count > maxCopies;
  const farmBlocked = (farm || wantsChain) && (invalidCopies || !farm || allPlates && !sequence.length);
  const machineConfig = useStore((s) => effectiveConfig(s, 'machine'));
  const record = useStore((s) => setupOf(s, printer));
  const model = useStore((s) => printerModel(s, printer)) || connection.model || '';
  const capabilities = printerCapabilities(model);
  const elegoo = !preview && kind === 'elegoolink';
  const flashforge = !preview && kind === 'flashforge' && !!connection.serial && connection.has_secret;
  const ad5x = flashforge && /ad5x|adventurer\s*5x/i.test(`${model} ${connection.model ?? ''}`);
  const [useIFS, setUseIFS] = useState(true);
  const [ifsSlots, setIFSSlots] = useState<Record<number, number>>({});
  const [leveling, setLeveling] = useState(kind !== 'elegoolink' && kind !== 'flashforge');
  const [flowCali, setFlowCali] = useState(false);
  const [vibration, setVibration] = useState(true);
  const [timelapse, setTimelapse] = useState(false);
  const products = useStore((s) => slotFilaments(s).map((id) => profileInfo(s, 'filament', id).product ?? '').join('\n')).split('\n');
  const lines = useFilamentLines(products), variant = useStore((s) => variantOf(s, printer).id);
  const filamentKey = useStore((s) => JSON.stringify(slotFilaments(s).map((key, i) => {
    const config = effectiveConfig(s, 'filament', i), line = lines[i];
    return { key, type: valueAt(config.filament_type, 0), color: filamentColor(s, i + 1), name: products[i] || profileInfo(s, 'filament', key).name,
      vendor: valueAt(config.filament_vendor, 0), id: line && tuningFor(line, variant)?.source.filament_id, requiredHRC: Number(valueAt(config.required_nozzle_HRC, 0, '0')),
      printable: Number(valueAt(config.filament_printable, 0, '3')), compatibility: Number(valueAt(config.filament_extruder_compatibility, 0, '0')) };
  })));
  const resolvedTypes = (JSON.parse(useStore((s) => JSON.stringify(slotFilaments(s).map((_, i) => { const v = selectionValues(s, 'filament', i); return v.state === 'ready' ? valueAt(v.values.filament_type, 0) : null; })))) as (string | null)[]).map((t) => t ?? undefined);
  const multiNozzle = useStore((st) => nozzleCount(st, printer)) > 1;
  const sliced = useSlicedMapping(jobId, bambu && jobReady);
  const filaments = useMemo(() => (JSON.parse(filamentKey) as SendFilament[]).map((filament, i) => {
    const nozzle = sliced?.mapping?.filament_map[i];
    const material = sliced?.mapping?.materials.find((row) => row.slot === i + 1);
    return { ...filament, ...material, color: filament.color || material?.color || '', hasFilamentSwitch: sliced?.mapping?.has_filament_switch, ...(multiNozzle && nozzle && nozzle > 0 ? { extruder: nozzle - 1 } : {}) };
  }), [filamentKey, sliced?.mapping, multiNozzle]);
  const liveTrays = status?.online ? status.trays : undefined;
  const [readTraysList, setReadTrays] = useState<Tray[] | null>(null);
  const trays = liveTrays ?? readTraysList;
  const [amsError, setAmsError] = useState('');
  const [plan, setPlan] = useState<SendPlanSlot[] | null>(null);
  const [planError, setPlanError] = useState('');
  const trayKey = JSON.stringify(trays?.map((t) => [t.id, t.type]) ?? null);
  useEffect(() => {
    setPlan(null); setPlanError('');
    if (!bambu || !jobId || !jobReady) return;
    let live = true;
    readSendPlan(jobId, printer).then((rows) => { if (live) setPlan(rows); }, (e) => { if (live) setPlanError(errorText(e)); });
    return () => { live = false; };
  }, [bambu, jobId, jobReady, printer, trayKey]);
  const trayOf = (row: SendPlanSlot | undefined) => row?.tray ? trays?.find((t) => slotOf(t) === row.tray) : undefined;
  const shown = useMemo(() => (plan ?? []).map((row) => trayOf(row)?.id ?? -1), [plan, trays]); // eslint-disable-line react-hooks/exhaustive-deps
  const where = (row: SendPlanSlot) => { const t = trayOf(row); return t && trays ? trayCode(t, trays) : row.tray ?? ''; };
  const used = (plan ?? []).filter((row) => row.used);
  const unmapped = used.flatMap((row) => row.state === 'unassigned' ? [`Filament ${row.filament}'s slot isn't on a tray of this printer.`]
    : row.state === 'mismatch' && !row.reported?.type ? [`Filament ${row.filament}'s tray (${where(row)}) ${row.reported ? 'is empty' : "isn't reported by the printer"}.`] : []);
  const mismatched = used.filter((row) => row.state === 'mismatch' && !!row.reported?.type);
  const usedSlots = new Set(plan?.some((row) => row.used) ? used.map((row) => row.filament)
    : (sliced?.mapping?.materials ?? []).filter((m) => m.object || m.support).map((m) => m.slot));
  const listed = filaments.flatMap((f, i) => !usedSlots.size || usedSlots.has(i + 1) ? [{ f, i }] : []);
  const sendState = usePrinterSend();
  const { transfer, error } = sendState.context;
  const busy = sendState.value === 'connecting' || sendState.value === 'sending';
  const [working, setWorking] = useState('');

  useEffect(() => {
    const current = printerSend.machine.get().context;
    if (current.jobId && (current.jobId !== jobId || current.target !== printer) && printerSend.machine.get().value !== 'sending') printerSend.reset();
  }, [jobId, printer]);
  useEffect(() => {
    setReadTrays(null); setAmsError('');
    if (!bambu || liveTrays) return;
    let live = true;
    readTrays(printer).then((list) => { if (live) setReadTrays(list); }, (e) => { if (live) setAmsError(errorText(e)); });
    return () => { live = false; };
  }, [bambu, printer, !!liveTrays]);

  const materials = bambu && record ? preprintMaterialChecks(record, status, filaments, shown, trays ?? []) : [];
  const materialNotes = listed.flatMap(({ f, i }) => { const tray = trays?.find((t) => t.id === shown[i]), note = tray && materialNote(tray.type, f.name || 'This filament', resolvedTypes[i]); return note ? [`Filament ${i + 1}: ${note}`] : []; });
  const warnings = bambu && record ? [...preprintWarnings(record, machineConfig, status, filaments, shown, trays ?? []), ...materials.filter((row) => !row.blocked).map((row) => row.message), ...materialNotes] : [];
  const materialBlocks = materials.filter((row) => row.blocked);
  const send = async (start: boolean) => {
    if (!jobId || farmBlocked || sourceChanged) return;
    if (preview) {
      if (!preview.ready || !importedName || !fits || activePreviewFile(getState()) !== preview || start && kind === 'bambu-lan') return;
      await printerSend.submitFile(printer, preview.id, preview.file, importedName, start);
      return;
    }
    const chain = wantsChain ? { jobs: allPlates ? sequence.map((p) => p.job) : [jobId], repeats: count, tested_unload: true } : undefined;
    if (chain && !await confirmDialog('Confirm Auto unload', `Continue with ${plateCount * count} prints only after testing Auto unload on ${connection.name}. The printer’s time and material estimates cover one plate.`, ['Auto unload tested', 'Cancel'])) return;
    if (start && warnings.length && !await confirmDialog('Check printer setup', warnings.join('\n'), ['Print anyway', 'Cancel'])) return;
    if (start && mismatched.length && !await confirmDialog('Print from these trays?', mismatched.map((row) =>
      `Filament ${row.filament} (${where(row)}): ${row.reported!.type} loaded, print expects ${row.expected.type || 'another material'}.`).join('\n'), ['Print anyway', 'Cancel'])) return;
    const options = flashforge ? { bed_leveling: leveling, ...(ad5x ? { flashforge_ifs: useIFS, ifs_slots: useIFS ? ifsSlots : {} } : {}) } : elegoo ? { bed_leveling: leveling, timelapse } : !bambu ? {} : { bed_leveling: leveling, flow_cali: flowCali, vibration_cali: vibration, timelapse: capabilities.timelapse && timelapse,
      ...(start && mismatched.length ? { override: mismatched.map((row) => row.slot) } : {}) };
    const current = getState();
    if (activePreviewFile(current) || current.job.id !== jobId || current.job.stale || chain && (current.printer !== printer || !canSendCopies(current) ||
      allPlates && JSON.stringify(sendSequence(current)) !== sequenceKey)) {
      toast('senddialog_failed', { detail: 'The slices changed. Check the current plates and try again.' });
      return;
    }
    setAttempt(chain ? { job: jobId, repeats: count, sequence: allPlates ? sequenceKey : null } : undefined);
    await printerSend.submit(printer, jobId, { start, filename: exportFilename(current), ...options, ...(chain ? { chain } : {}) });
  };
  const handOff = async () => {
    if (!jobId) return;
    setWorking('connect');
    try { await window.orcaDesktop!.bambuConnect!(jobId, exportFilename()); toast('opened_bambu_connect'); }
    catch (e) { toast('senddialog_failed', { detail: errorText(e) }); } finally { setWorking(''); }
  };

  const mine = transfer && transfer.printer === printer && sendState.context.jobId === jobId ? transfer : null;
  const shownTransfer = useStore((s) => (mine && s.printerConnections.transfers.find((t) => t.id === mine.id)) || mine);
  const outcome = shownTransfer ? sendOutcome(shownTransfer) : busy ? { tone: 'progress' as const, title: `Sending to ${connection.name}`, detail: 'Connecting to the printer…' } : null;
  const running = status?.online && (status.state === 'printing' || status.state === 'paused' || status.state === 'busy');
  const blocked = sourceChanged ? 'The preview changed. Reopen Send to use the current file.'
    : preview && !fits ? `${KIND_LABEL[kind]} cannot receive this file directly.`
    : !jobId || !jobReady ? 'Slice your plate first before sending it to the printer.' : !fits ? `${KIND_LABEL[kind]} takes .${connectionOutput(kind)} files; this printer profile exports .${output}.` : '';
  const nozzleMap = sliced?.mapping?.filament_map;
  const unmappedNozzle = nozzleMap && [...usedSlots].filter((n) => !(nozzleMap[n - 1] > 0));
  const nozzleNote = !bambu || !multiNozzle || !jobReady ? null : !sliced ? { error: false, text: 'Checking nozzle settings from slice…' }
    : sliced.error ? { error: true, text: sliced.error }
    : !nozzleMap ? { error: true, text: "This slice doesn't say which nozzle each filament uses. Slice again." }
    : unmappedNozzle?.length ? { error: true, text: `Filament ${unmappedNozzle.join(', ')} ${unmappedNozzle.length > 1 ? "aren't" : "isn't"} assigned to a nozzle in this slice. Slice again.` } : null;
  const needsNozzleMap = !!nozzleNote;
  const needsMap = needsNozzleMap || bambu && (!plan || unmapped.length > 0);
  const filename = shownTransfer?.filename ?? importedName ?? exportFilename();
  const file = <p className="send-file" title={filename}><span>{filename}</span><span>{preview ? 'Opened file' : shownTransfer?.prints ? `${shownTransfer.prints} prints` : allPlates && sequence.length ? `Plates ${sequence.map((p) => p.index).join(', ')}` : `Plate ${plateIndex}`}</span></p>;

  if (outcome && (busy || sendState.value === 'sent' || mine?.state === 'failed' || mine?.state === 'cancelled')) {
    const t = shownTransfer, settled = !busy, failedSend = outcome.tone === 'error';
    const retryChain = t?.prints && (attempt?.job !== jobId || attempt?.repeats !== count ||
      attempt?.sequence !== (allPlates ? sequenceKey : null) || plateCount * count !== t.prints || farmBlocked);
    const jobLine = settled && t?.outcome === 'printing' && status?.online ? status.state === 'busy' ? 'Preparing to print…'
      : status.state === 'printing' || status.state === 'paused' ? [status.state === 'paused' ? 'Paused' : '', status.progress != null ? `${Math.round(status.progress * 100)}%` : '',
        status.remaining_s ? `${Math.round(status.remaining_s / 60)} min left` : ''].filter(Boolean).join(SEP) : '' : '';
    const bar = !t ? 0 : t.state === 'uploading' ? t.sent / Math.max(1, t.total) : t.state === 'starting' ? 1
      : jobLine && status?.progress != null && (status.state === 'printing' || status.state === 'paused') ? status.progress : null;
    const meter = busy ? outcome.detail : jobLine;
    return <>
      <ModalBody className="send-body send-state">
        <div className="send-state-text" role={failedSend ? 'alert' : 'status'}>
          <h3 data-tone={outcome.tone}>{outcome.title}</h3>
          {file}
          {!busy && outcome.detail && <p>{outcome.detail}</p>}
          {failedSend && t?.recovery && <p className="send-recovery">{t.recovery}</p>}
        </div>
        {(bar != null || meter) && <div className="send-meter">
          {bar != null && <div className="progress"><div className="progress-fill" style={{ width: `${100 * bar}%` }} /></div>}
          {meter && <span>{meter}</span>}
        </div>}
      </ModalBody>
      <ModalFooter>
        {busy && t?.state !== 'starting' ? <button type="button" className="btn" disabled={t?.state !== 'uploading'} onClick={() => printerSend.cancel()}>Cancel upload</button> : busy ? <button type="button" className="btn-primary" onClick={close}>Done</button> : failedSend ? <>
          {t?.reason === 'credentials' && <button type="button" className="btn" onClick={() => { printerSend.reset(); edit(); }}>Connection settings</button>}
          {retryChain ? <button type="button" className="btn-primary" onClick={() => printerSend.reset()}>Back to Send</button>
            : <button type="button" className="btn-primary" disabled={!!blocked || farmBlocked} onClick={() => void send(!!t?.start)}>Retry</button>}
        </> : <>
          <button type="button" className="btn" onClick={() => { close(); openDevice(); }}>Open in Device</button>
          <button type="button" className="btn-primary" onClick={close}>Done</button>
        </>}
      </ModalFooter>
    </>;
  }
  return <>
    <ModalBody className="send-body">
      {head}
      {file}
      {nozzleNote && <div className={nozzleNote.error ? 'warning-text' : 'send-meta'} role={nozzleNote.error ? 'alert' : 'status'}>{nozzleNote.text}</div>}
      {preview && fits && <p className="send-note">{kind === 'bambu-lan' ? 'Imported files can only be uploaded to this printer.' : 'Check that this G-code was sliced for the selected printer, nozzle and material.'}</p>}
      {blocked && <div className="warning-text">{blocked}</div>}
      {farm && <section className="send-section" aria-label="Auto unload">
        {sequence.length > 0 && <label className="modal-check"><Check checked={allPlates} disabled={busy} onCheckedChange={(checked) => {
          setAllPlates(checked);
          if (checked && count > Math.floor(99 / sequence.length)) setCopies('1');
        }} />Send all plates in sequence</label>}
        <label className="send-copies">
          <span>{allPlates ? 'Copies of the sequence' : 'Copies to print'}</span>
          <input className="text num" type="number" inputMode="numeric" min={1} max={maxCopies} step={1}
            value={copies} disabled={busy} aria-invalid={invalidCopies} onChange={(e) => setCopies(e.target.value)} />
        </label>
        {invalidCopies ? <p className="warning-text">Enter a whole number from 1 to {maxCopies}.</p>
          : wantsChain && !farmBlocked && <p className="send-meta">{plateCount * count} prints total</p>}
      </section>}
      {farmBlocked && wantsChain && !invalidCopies && <p className="warning-text">The Auto unload slices changed. Reopen Send after slicing again.</p>}
      {bambu && fits && <div className="send-options" role="group" aria-label="Print options">
        <label className="modal-check"><Check checked={leveling} disabled={busy} onCheckedChange={setLeveling} />Bed leveling</label>
        <label className="modal-check"><Check checked={flowCali} disabled={busy} onCheckedChange={setFlowCali} />Flow calibration</label>
        <label className="modal-check"><Check checked={vibration} disabled={busy} onCheckedChange={setVibration} />Vibration calibration</label>
        {capabilities.timelapse && <label className="modal-check"><Check checked={timelapse} disabled={busy} onCheckedChange={setTimelapse} />Timelapse</label>}
      </div>}
      {flashforge && fits && <div className="send-options" role="group" aria-label="Print options">
        <label className="modal-check"><Check checked={leveling} disabled={busy} onCheckedChange={setLeveling} />Bed leveling</label>
        {ad5x && <label className="modal-check"><Check checked={useIFS} disabled={busy} onCheckedChange={setUseIFS} />Use IFS</label>}
      </div>}
      {ad5x && useIFS && fits && <section className="send-section" aria-label="IFS slots">
        <div className="send-section-head"><h3>IFS slots</h3></div>
        <ul className="send-filaments">{listed.map(({ f, i }) => <li key={i}>
          <SlotChip n={i + 1} colour={f.color} /><span className="send-filament-name">{f.name || f.type}</span>
          <Dropdown className="combo" aria-label={`IFS slot for filament ${i + 1}`} disabled={busy} value={String(ifsSlots[i] ?? 0)}
            onValueChange={(value) => setIFSSlots((slots) => ({ ...slots, [i]: Number(value) }))}
            options={[{ value: '0', label: 'Auto match' }, ...[1, 2, 3, 4].map((slot) => ({ value: String(slot), label: `Slot ${slot}` }))]} />
        </li>)}</ul>
      </section>}
      {elegoo && fits && <div className="send-options" role="group" aria-label="Print options">
        <label className="modal-check"><Check checked={leveling} disabled={busy} onCheckedChange={setLeveling} />Bed leveling</label>
        <label className="modal-check"><Check checked={timelapse} disabled={busy} onCheckedChange={setTimelapse} />Timelapse</label>
      </div>}
      {bambu && fits && (
        <section className="send-section" aria-label="Filaments"><div className="send-section-head"><h3>Filaments</h3></div>
          {plan ? <ul className="send-filaments">{listed.map(({ f, i }) => {
            const row = plan[i], t = trayOf(row);
            return <li key={i}><SlotChip n={i + 1} colour={f.color} /><span className="send-filament-name" title={f.name}>{f.name || f.type}</span>
              {row?.used && row.tray && <><span className="send-arrow" aria-hidden>→</span>{t && <span className="ams-swatch" style={{ background: t.color }} aria-hidden />}{where(row)}</>}</li>;
          })}</ul> : planError || amsError ? <p className="warning-text">{`Oops! Couldn't read your printer's slots: ${planError || amsError}`}</p>
            : <ul className="send-filaments" role="status" aria-busy="true" aria-label="Checking your printer's slots…">{listed.map(({ f, i }) => <li key={i}><SlotChip n={i + 1} colour={f.color} /><span className="send-filament-name">{f.name || f.type}</span><Skeleton width={96} height={12}/></li>)}</ul>}
          {unmapped.map((line) => <p key={line} className="warning-text">{line} <button type="button" className="link" onClick={() => { close(); openDevice(); }}>Change slots</button></p>)}
        </section>
      )}
      {materialBlocks.map((row) => <div key={row.message} className="warning-text" role="alert">{row.message}</div>)}
      {warnings.map((warning) => <div key={warning} className="warning-text">{warning}</div>)}
      {running && <p className="send-note" role="status">{connection.name} is {status!.state === 'paused' ? 'paused mid-print' : 'printing'}. You can start a new print once it finishes, or use Upload only right now.</p>}
      {error && <div role="alert" className="warning-text">{sentence(error)}</div>}
    </ModalBody>
    <ModalFooter>
      {!preview && sendState.value === 'failed' && <button type="button" className="btn" onClick={() => void printerSend.retry()}>Reconnect</button>}
      {kind === 'bambu-connect' ? (window.orcaDesktop?.bambuConnect
        ? <button type="button" className="btn-primary" disabled={!!blocked || !!working} onClick={() => void handOff()}>Open in Bambu Connect</button>
        : <button type="button" className="btn-primary" disabled={!!blocked} onClick={() => void download()}>Download .gcode.3mf</button>) : <>
        <button type="button" className="btn" disabled={busy || !!blocked || farmBlocked} onClick={() => void send(false)}>Upload only</button>
        <button type="button" className="btn-primary" disabled={busy || !!blocked || farmBlocked || (preview && kind === 'bambu-lan') || needsMap || running || !!materialBlocks.length} onClick={() => void send(true)}>Print</button>
      </>}
    </ModalFooter>
  </>;
}
