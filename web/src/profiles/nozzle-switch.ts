import type { Config } from '../api/types';
import { sameValue } from '../state/value-equality';
import { getState, toast, type State } from '../state/store';
import { commitRecords } from './transactions';
import type { ResolveResponse } from '../flow/resolved';
import { catalogLine, defaultVariant } from '../catalog/read';
import type { CatalogVariant } from '../catalog/types';
import { extruderLabel } from '../multinozzle/config';
import type { PrinterRecord } from './records';

const PRINTER_OWNED = /_gcode$|^printable_|^bed_|^curr_bed_type$|host|^thumbnails|^printer_notes$/;
const nozzleDependent = (key: string, from: Config, to: Config) => !PRINTER_OWNED.test(key) && (key in from || key in to) && !sameValue(key, from[key], to[key]);

const printerOf = (id: string) => getState().records.printers.find((p) => p.id === id && !p.archived);
const label = (key: string) => key.replace(/_/g, ' ');

export async function switchNozzle(printerId: string, size: number, extruder?: number): Promise<string[]> {
  const before = printerOf(printerId);
  if (!before?.nozzles[0]) throw new Error('Oops! That printer isn\'t available right now.');
  if (extruder !== undefined && !before.nozzles[extruder]) throw new Error(`Hmm, ${before.name} doesn't have a ${extruder + 1} nozzle.`);
  const line = await catalogLine('printers', before.model), to = defaultVariant(line, size), from = line.variants.find((v) => v.id === before.nozzles[extruder ?? 0].variant);
  if (!to) throw new Error(`Hmm, ${before.model} doesn't have a ${size} mm nozzle in the catalog.`);
  if (Math.max(1, to.extruders) !== before.nozzles.length) throw new Error(`Hmm, ${before.model}'s ${size} mm nozzle doesn't fit ${before.name}'s ${before.nozzles.length} extruders.`);
  const switching = (i: number) => extruder === undefined || i === extruder;
  if (before.nozzles.every((n, i) => !switching(i) || (n.variant === to.id && n.diameter === size))) return [];
  const dropped: string[] = [], machine: Config = {};
  for (const [k, v] of Object.entries(before.machine ?? {})) if (from && nozzleDependent(k, from.values, to.values)) dropped.push(k); else machine[k] = v;
  const next: PrinterRecord = { ...before, nozzles: before.nozzles.map((n, i) => switching(i) ? { ...n, variant: to.id, diameter: size } : { ...n }), machine };
  await sliceable(next);
  await commitRecords([{ kind: 'printer', record: next }], { label: 'Nozzle', apply: (s) => follow(s, printerId, from, to, dropped) });
  const undo = { action: { label: 'Undo', run: () => void restore(before) } };
  const side = extruder === undefined || before.nozzles.length === 1 ? undefined : extruderLabel(extruder, before.nozzles.length, before.vendor === 'BBL');
  if (dropped.length) toast('nozzle_switched_dropped', { name: before.name, size, side, dropped: dropped.map(label).join(', ') }, undo);
  else toast('nozzle_switched', { name: before.name, size, side }, undo);
  return dropped;
}

export async function setNozzleDiameter(printerId: string, diameter: number, extruder?: number): Promise<void> {
  const before = printerOf(printerId);
  if (!before?.nozzles[0]) throw new Error('Oops! That printer isn\'t available right now.');
  if (extruder !== undefined && !before.nozzles[extruder]) throw new Error(`Hmm, ${before.name} doesn't have a ${extruder + 1} nozzle.`);
  if (!(diameter >= 0.1 && diameter <= 2)) throw new Error('Nozzles have to be between 0.1 and 2 mm!');
  const next = { ...before, nozzles: before.nozzles.map((n, i) => extruder === undefined || i === extruder ? { ...n, diameter } : { ...n }) };
  await sliceable(next);
  await commitRecords([{ kind: 'printer', record: next }], { label: 'Nozzle' });
}

async function sliceable(next: PrinterRecord) {
  const s = getState();
  if (!s.api || !s.process) return;
  const slots = next.slots.filter((slot) => slot.filament);
  const request = { printer: next.id, print: s.process, filaments: slots.map((slot) => slot.filament), usedSlots: slots.map((_, i) => i + 1), layerHeight: null, project: {} };
  const reason = async (drafts?: object) => {
    const r = await fetch('/api/resolve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...request, ...(drafts ? { drafts } : {}) }) });
    if (!r.ok) return null;
    const answer = await r.json() as ResolveResponse, status = [answer.printer.status, answer.print.status].find((x) => !x.ok);
    return status && !status.ok && status.code === 'unresolved' ? status.message : null;
  };
  const [now, proposed] = await Promise.all([reason(), reason({ nozzles: { [next.id]: next.nozzles } })]);
  if (proposed && proposed !== now) throw new Error(proposed);
}

function follow(s: State, printerId: string, from: CatalogVariant | undefined, to: CatalogVariant, dropped: string[]): Partial<State> {
  if (s.printer !== printerId || !from) return {};
  const strip = (config: Config) => Object.fromEntries(Object.entries(config).filter(([k]) => !nozzleDependent(k, from.values, to.values) || (dropped.push(k), false)));
  return { dirty: { ...s.dirty, machine: strip(s.dirty.machine) }, projectPresets: s.projectPresets && { ...s.projectPresets, machine: strip(s.projectPresets.machine) } };
}

async function restore(previous: PrinterRecord) {
  const current = printerOf(previous.id);
  if (!current) { toast('cant_undo_because_printer'); return; }
  try { await commitRecords([{ kind: 'printer', record: { ...previous, revision: current.revision } }], { label: 'Nozzle' }); toast('nozzle_restored', { name: previous.name }); }
  catch (e) { toast('nozzle_switch_failed_2', { detail: e instanceof Error ? e.message : String(e) }); }
}
