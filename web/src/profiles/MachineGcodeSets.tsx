import { useState } from 'react';
import autoUnloadBlock from 'virtual:letterloop-auto-unload';
import type { Config } from '../api/types';
import { confirmDialog, promptDialog } from '../components/Ask';
import { Dropdown } from '../components/Dropdown';
import { DEFAULT_GCODE_SET, machineGcodeKey, NAME_MAX, nameLength, ownMachineGcode, type PrinterRecord } from './records';
import { commitRecords } from './transactions';
import './machine-gcode-sets.css';

const AUTO_UNLOAD = 'Auto unload';
const UNLOAD_MARKER = '; LETTERLOOP AUTO UNLOAD BEGIN';
const UNLOAD_MODELS = ['Bambu Lab X1 Carbon', 'Bambu Lab X1E', 'Bambu Lab P1P', 'Bambu Lab P1S', 'Bambu Lab P2S'];

function autoUnloadEnd(config: Config) {
  const model = config.printer_model;
  const area = config.printable_area;
  const end = config.machine_end_gcode;
  const height = Number(config.printable_height);
  if (typeof model !== 'string' || !UNLOAD_MODELS.includes(model) || !Number.isFinite(height) || height < 250
    || !Array.isArray(area) || area.length !== 4 || !['0x0', '256x0', '256x256', '0x256'].every((point) => area.some((v) => v === point))
    || typeof end !== 'string' || end.includes(UNLOAD_MARKER)) return;
  const gcode = end.replace(/\r\n/g, '\n');
  const park = [...gcode.matchAll(/^M400\s*;[^\n]*\nM17 S[ \t]*$/gm)];
  if (park.length !== 1 || park[0].index == null || gcode.lastIndexOf('M621') < 0 || gcode.lastIndexOf('M621') >= park[0].index) return;
  return { gcode, index: park[0].index };
}

export function MachineGcodeSets({ printer, config, dirty, disabled, onPending }: { printer: PrinterRecord; config: Config; dirty: boolean; disabled: boolean; onPending(value: boolean): void }) {
  const [error, setError] = useState('');
  const { active, inactive } = printer.machineGcodeSets ?? { active: DEFAULT_GCODE_SET, inactive: [] };
  const names = [active, ...inactive.map((set) => set.name)];
  const options = names.sort((a, b) => a === DEFAULT_GCODE_SET ? -1 : b === DEFAULT_GCODE_SET ? 1 : a.localeCompare(b)).map((name) => ({ value: `set:${name}`, label: name }));
  const current = ownMachineGcode(printer);
  const available = autoUnloadEnd(config);
  const nameUsed = (name: string) => names.some((existing) => existing.toLowerCase() === name.toLowerCase());
  const blocked = dirty || disabled;

  const write = async (next: string, values: Config, others = [...inactive, { name: active, values: current }]) => {
    if (blocked) return;
    onPending(true);
    setError('');
    try {
      const nonGcode = Object.fromEntries(Object.entries(printer.machine ?? {}).filter(([key]) => !machineGcodeKey(key)));
      const record = { ...printer, machine: { ...nonGcode, ...values }, machineGcodeSets: others.length ? { active: next, inactive: others } : undefined };
      await commitRecords([{ kind: 'printer', record, base: printer }], { label: 'Machine G-code sets' });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      onPending(false);
    }
  };

  const select = (name: string) => {
    const target = inactive.find((set) => set.name === name);
    if (target) void write(name, target.values, [...inactive.filter((set) => set !== target), { name: active, values: current }]);
  };
  const add = async () => {
    const name = await promptDialog('New machine G-code set', '', (value) => !value ? 'Enter a name.' : nameLength(value) > NAME_MAX ? `Use at most ${NAME_MAX} characters.` : nameUsed(value) ? 'That set already exists.' : null);
    if (name) await write(name, current);
  };
  const addUnload = async () => {
    if (!available || !await confirmDialog('Add Auto unload G-code set', 'Use this set only on a compatible printer with FarmLoop Stage 1 hardware installed. Test the unload with a supervised single print before chaining prints.', ['Add Auto unload', 'Cancel'])) return;
    const { gcode, index } = available;
    await write(AUTO_UNLOAD, { ...current, machine_end_gcode: `${gcode.slice(0, index)}${autoUnloadBlock.trimEnd()}\n\n${gcode.slice(index)}` });
  };
  const remove = async () => {
    const original = inactive.find((set) => set.name === DEFAULT_GCODE_SET);
    if (original && await confirmDialog('Delete G-code set', `Delete ${active} and select Default?`, ['Delete set', 'Cancel'], true)) {
      await write(DEFAULT_GCODE_SET, original.values, inactive.filter((set) => set !== original));
    }
  };

  return <section className="machine-gcode-sets" aria-label="Machine G-code sets">
    <div className="machine-gcode-set-controls">
      <span>G-code set</span>
      <Dropdown aria-label="Machine G-code set" value={`set:${active}`} options={options} onValueChange={(value) => select(value.slice(4))} disabled={blocked} />
      <button type="button" className="btn" disabled={blocked} onClick={() => void add()}>New set</button>
      {available && !nameUsed(AUTO_UNLOAD) && <button type="button" className="btn" disabled={blocked} onClick={() => void addUnload()}>Add Auto unload</button>}
      {active !== DEFAULT_GCODE_SET && <button type="button" className="btn-ghost" disabled={blocked} onClick={() => void remove()}>Delete set</button>}
    </div>
    {dirty && <p>Save or revert your printer edits before switching sets.</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
