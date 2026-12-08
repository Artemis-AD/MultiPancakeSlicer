import { useId, useState } from 'react';
import { appUrl } from '../app-url';
import { openLibrary } from '../navigation';
import { printerCover } from '../profiles/metadata';
import { DeviceCamera } from './DeviceCamera';
import { KIND_LABEL, presenceStatus, statusLine, statusTone, type PrinterConnection, type PrinterConnections, type PrinterStatus } from './connections';
import './printer-dashboard.css';

type Setup = { key: string; name: string; vendor: string; model: string };

function PrintPreview({ job }: { job?: PrinterStatus['job'] }) {
  const [failed, setFailed] = useState(false);
  return <div className="fleet-preview">
    {job?.thumbnail && !failed
      ? <img src={appUrl(job.thumbnail)} alt={`Print preview for plate ${job.plate}`} onError={() => setFailed(true)} />
      : <span>No preview</span>}
  </div>;
}

function PrinterCard({ connection, setup, status, live, onSelect }: { connection: PrinterConnection; setup?: Setup; status?: PrinterStatus; live: boolean; onSelect(printer: string): void }) {
  const id = useId();
  const name = setup?.name ?? connection.name;
  const online = live && !!status?.online;
  const active = online && (status.state === 'printing' || status.state === 'paused' || (status.state === 'busy' && !!status.file));
  const progress = active && status.progress != null ? Math.max(0, Math.min(1, status.progress)) : undefined;
  const remaining = active && status.remaining_s != null ? Math.max(0, Math.round(status.remaining_s / 60)) : undefined;
  const job = active ? status.job : undefined;
  let state = presenceStatus(live, connection, status, true);
  if (online && status.state !== 'unknown') {
    const label = status.state === 'printing' ? 'Printing' : status.state === 'paused' ? 'Paused' : statusLine(status);
    state = { label, tone: statusTone(status) };
  }
  const cover = setup && printerCover(setup.vendor, {}, setup.model);
  const cameraAvailable = online && connection.kind !== 'bambu-connect' && status.state !== 'unknown';

  return <article className="fleet-card" aria-labelledby={id}>
    <header className="fleet-card-head">
      <div>
        <h2 id={id}>{name}</h2>
        <p>{setup?.model || connection.model || KIND_LABEL[connection.kind]}</p>
      </div>
      <span className="fleet-status status-text" data-tone={state.tone}>{state.label}</span>
    </header>
    {cameraAvailable ? <DeviceCamera key={connection.id} printer={connection.printer} cover={cover} />
      : <div className="fleet-camera-placeholder">{connection.kind === 'bambu-connect' || status?.state === 'unknown' ? 'Live camera unavailable' : !status || status.link === 'connecting' ? 'Waiting for printer' : 'Camera offline'}</div>}
    <div className="fleet-job">
      {active ? <>
        <PrintPreview key={JSON.stringify([job?.id, job?.sent_at, job?.thumbnail, status.file])} job={job} />
        <div className="fleet-job-details">
          <strong title={status.file}>{status.file?.replace(/(?:\.gcode(?:\.3mf)?|\.3mf)$/i, '') || 'Current print'}</strong>
          {progress == null ? <p>Progress unavailable</p> : <div className="device-job-progress">
            <progress max={1} value={progress} aria-label={`Print progress for ${name}`} />
            <span>{Math.round(progress * 100)}%</span>
          </div>}
          <div className="fleet-job-meta">
            {job && <span>Plate {job.plate}</span>}
            {!!status.layer && <span>Layer {status.layer}{status.layers != null && ` / ${status.layers}`}</span>}
            {remaining != null && <span>{remaining >= 60 ? `${Math.floor(remaining / 60)} h ${remaining % 60}` : remaining} min left</span>}
          </div>
        </div>
      </> : <p>{online && status.state !== 'unknown' ? 'No active print' : 'Print status unavailable'}</p>}
    </div>
    {setup && <footer className="fleet-card-actions"><button type="button" className="btn" aria-label={`Open ${name} details`} onClick={() => onSelect(setup.key)}>Open details</button></footer>}
  </article>;
}

export function PrinterDashboard({ connections, setups, onSelect }: { connections: PrinterConnections; setups: Setup[]; onSelect(printer: string): void }) {
  const setupByKey = new Map(setups.map((setup) => [setup.key, setup]));
  const printers = connections.connections.filter((connection) => connection.printer)
    .map((connection) => ({ connection, setup: setupByKey.get(connection.printer), status: connections.status[connection.printer] }))
    .sort((a, b) => (a.setup?.name ?? a.connection.name).localeCompare(b.setup?.name ?? b.connection.name));
  const online = printers.filter(({ status }) => status?.online).length;
  const printing = printers.filter(({ status }) => status?.online && status.state === 'printing').length;
  return <section className="fleet-dashboard" aria-label="Printer dashboard">
    <header className="fleet-header">
      <h1>Printer dashboard</h1>
      {connections.live && printers.length > 0 && <p>{online} of {printers.length} online · {printing} printing</p>}
    </header>
    {printers.length ? <ul className="fleet-grid">{printers.map(({ connection, setup, status }) => <li key={connection.printer}>
      <PrinterCard connection={connection} setup={setup} status={status} live={connections.live} onSelect={onSelect} />
    </li>)}</ul> : <div className="fleet-empty">
      {connections.enabled == null ? <p role="status">Loading printer connections…</p> : connections.enabled ? <>
        <h2>No connected printers</h2>
        <p>Connect a printer to see its print progress and camera here.</p>
        <button type="button" className="btn" onClick={() => openLibrary('machine')}>Manage printers</button>
      </> : <p>Printer connections are switched off on this PancakeSlicer service.</p>}
    </div>}
  </section>;
}
