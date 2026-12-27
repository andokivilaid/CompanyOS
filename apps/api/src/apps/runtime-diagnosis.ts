/**
 * What a machine that failed readiness looked like, read before the machine
 * is removed. Without it a failed release left only "kortix-appd status
 * returned 502" behind: no app output, no exit, no listening port.
 *
 * Each probe is independent and best-effort. A probe that fails says so in
 * the report; it never hides the readiness error that triggered it.
 */

/** Where kortix-appd writes its pid and its own stdout/stderr (main.go daemonize). */
export const APPD_PID_PATH = '/tmp/kortix-appd.pid';
export const APPD_BOOTSTRAP_LOG_PATH = '/tmp/kortix-appd-bootstrap.log';
/** The last bytes of the bootstrap log read back. It holds every app, caddy and appd line. */
export const DIAGNOSIS_LOG_TAIL_BYTES = 16 * 1024;
/** Lines of output kept in the release log. */
export const DIAGNOSIS_LOG_LINES = 80;

export interface DiagnosisTarget {
  /** The port the App serves on (Caddy proxies 8080 to it). */
  targetPort: number | null;
  /** Guest paths that must be volume mountpoints. */
  mounts: string[];
  command: string[] | null;
}

export interface AppdStatusSnapshot {
  status?: string;
  ready?: boolean;
  reason?: string;
  restarts?: number;
  last_exit?: string;
}

export interface AppRuntimeDiagnosisSources {
  /** kortix-appd `/v1/status`; throws when appd does not answer. */
  status(): Promise<AppdStatusSnapshot>;
  /** kortix-appd `/v1/logs` lines as `[source] line`; throws when appd does not answer. */
  logLines(): Promise<string[]>;
  /** A guest file (tail when `tailBytes`), null when absent. Undefined: the provider cannot read files. */
  readFile?: (path: string, tailBytes?: number) => Promise<string | null>;
}

export interface AppRuntimeDiagnosis {
  /** One line for the deployment error and the `machine_diagnostics` event. */
  summary: string;
  /** Output lines (app, caddy, appd) for `machine_log` events, oldest first. */
  lines: string[];
  data: {
    appd: { answered: boolean; status?: AppdStatusSnapshot; error?: string; pid?: number | null; running?: boolean | null };
    process: { uid: number | null; gid: number | null } | null;
    listening: number[] | null;
    ports: { port: number; role: string; listening: boolean | null }[];
    mounts: { path: string; mounted: boolean | null; fsType: string | null }[];
    command: string[] | null;
    errors: string[];
  };
}

const CONTROL_PORT = 7331;
const INGRESS_PORT = 8080;

/** TCP ports in state LISTEN in a `/proc/net/tcp` or `/proc/net/tcp6` table. */
export function listeningPorts(table: string): number[] {
  const ports = new Set<number>();
  for (const line of table.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    // sl local_address rem_address st ...; 0A = TCP_LISTEN
    if (fields.length < 4 || fields[3] !== '0A') continue;
    const port = Number.parseInt(fields[1]!.split(':').pop() ?? '', 16);
    if (Number.isInteger(port) && port > 0) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/** The filesystem type mounted at `path` in a mountinfo table, null when nothing is mounted there. */
export function mountedFsType(mountinfo: string, path: string): string | null {
  for (const line of mountinfo.split('\n')) {
    const [left, right] = line.split(' - ');
    const fields = left?.trim().split(/\s+/) ?? [];
    if (fields.length < 5) continue;
    const point = fields[4]!.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
    if (point === path) return right?.trim().split(/\s+/)[0] ?? 'unknown';
  }
  return null;
}

/** The real uid and gid of a `/proc/<pid>/status` file. */
export function processIds(status: string): { uid: number | null; gid: number | null } {
  const id = (name: string) => {
    const match = status.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'));
    return match ? Number(match[1]) : null;
  };
  return { uid: id('Uid'), gid: id('Gid') };
}

/**
 * Caddy's per-request lines (`http.log.access`, `http.log.error`): while the
 * app is down every readiness probe adds two "connection refused" lines, and
 * they push the app's own output out of the tail. The port summary says it.
 */
function caddyRequestLog(line: string): boolean {
  return line.includes('[caddy]') && line.includes('"logger":"http.log.');
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function clip(line: string): string {
  return line.length > 1_000 ? `${line.slice(0, 1_000)}…` : line;
}

/** Run every probe and describe the machine. Never throws. */
export async function diagnoseAppRuntime(
  sources: AppRuntimeDiagnosisSources,
  target: DiagnosisTarget,
): Promise<AppRuntimeDiagnosis> {
  const errors: string[] = [];
  const data: AppRuntimeDiagnosis['data'] = {
    appd: { answered: false },
    process: null,
    listening: null,
    ports: [],
    mounts: [],
    command: target.command,
    errors,
  };
  let lines: string[] = [];

  try {
    data.appd.status = await sources.status();
    data.appd.answered = true;
  } catch (error) {
    data.appd.error = errorText(error);
  }
  if (data.appd.answered) {
    try {
      lines = await sources.logLines();
    } catch (error) {
      errors.push(`appd logs: ${errorText(error)}`);
    }
  }

  const read = sources.readFile;
  if (read) {
    const readOr = async (label: string, path: string, tailBytes?: number) => {
      try {
        return await read(path, tailBytes);
      } catch (error) {
        errors.push(`${label}: ${errorText(error)}`);
        return undefined;
      }
    };
    // A supervisor that answered already gave its log ring. One that did not
    // left its last words (and every app line) in the bootstrap log.
    if (!data.appd.answered) {
      const log = await readOr('bootstrap log', APPD_BOOTSTRAP_LOG_PATH, DIAGNOSIS_LOG_TAIL_BYTES);
      if (log != null) {
        const all = log.split('\n').filter((line) => line.trim() !== '');
        // A tail read starts mid-line.
        lines = log.length >= DIAGNOSIS_LOG_TAIL_BYTES ? all.slice(1) : all;
      } else if (log === null) {
        lines = [];
        errors.push('bootstrap log: absent (kortix-appd never started)');
      }
    }
    const pidText = await readOr('appd pid', APPD_PID_PATH);
    const pid = pidText ? Number.parseInt(pidText.trim(), 10) : NaN;
    data.appd.pid = Number.isInteger(pid) && pid > 0 ? pid : null;
    if (data.appd.pid) {
      const status = await readOr('appd process', `/proc/${data.appd.pid}/status`);
      data.appd.running = status === undefined ? null : status !== null && !/^State:\s+Z/m.test(status);
      if (status != null) data.process = processIds(status);
    } else {
      data.appd.running = pidText === undefined ? null : false;
    }
    const tcp = await readOr('tcp table', '/proc/net/tcp');
    const tcp6 = await readOr('tcp6 table', '/proc/net/tcp6');
    if (tcp != null || tcp6 != null) {
      data.listening = [...new Set([...listeningPorts(tcp ?? ''), ...listeningPorts(tcp6 ?? '')])].sort((a, b) => a - b);
    }
    const mountinfo = target.mounts.length > 0 ? await readOr('mount table', '/proc/1/mountinfo') : null;
    data.mounts = target.mounts.map((path) => {
      const fsType = mountinfo == null ? null : mountedFsType(mountinfo, path);
      return { path, mounted: mountinfo == null ? null : fsType !== null, fsType };
    });
  } else {
    data.mounts = target.mounts.map((path) => ({ path, mounted: null, fsType: null }));
  }

  const roles: [number, string][] = [[CONTROL_PORT, 'kortix-appd control'], [INGRESS_PORT, 'Caddy ingress']];
  if (target.targetPort && target.targetPort !== INGRESS_PORT) roles.push([target.targetPort, 'app']);
  data.ports = roles.map(([port, role]) => ({
    port,
    role,
    listening: data.listening === null ? null : data.listening.includes(port),
  }));

  lines = lines.filter((line) => !caddyRequestLog(line)).slice(-DIAGNOSIS_LOG_LINES).map(clip);
  return { summary: summarize(data, lines), lines, data };
}

function summarize(data: AppRuntimeDiagnosis['data'], lines: string[]): string {
  const parts: string[] = [];
  const appd = data.appd;
  if (appd.answered && appd.status) {
    const status = appd.status;
    parts.push(`kortix-appd answered: status=${status.status ?? 'unknown'} ready=${status.ready ?? false} restarts=${status.restarts ?? 0}`
      + (status.reason ? ` reason=${status.reason}` : '')
      + (status.last_exit ? ` last exit: ${status.last_exit}` : ''));
  } else if (appd.running === false) {
    parts.push(appd.pid ? `kortix-appd is not running (pid ${appd.pid} exited)` : 'kortix-appd never started');
  } else {
    parts.push('kortix-appd does not answer on port 7331');
  }
  if (data.process && data.process.uid !== null) {
    parts.push(`it runs as uid ${data.process.uid} gid ${data.process.gid ?? '?'}`);
  }
  const fatal = [...lines].reverse().find((line) => /restart budget exhausted|exited|panic|fatal|error/i.test(line));
  if (!appd.answered && fatal) parts.push(`last appd line: ${fatal.slice(0, 300)}`);
  const appPort = data.ports.find((port) => port.role === 'app') ?? data.ports.find((port) => port.role === 'Caddy ingress');
  if (data.listening !== null && appPort) {
    parts.push(`port ${appPort.port} (${appPort.role}) is ${appPort.listening ? '' : 'not '}listening`
      + `; listening: ${data.listening.length ? data.listening.join(', ') : 'none'}`);
  }
  for (const mount of data.mounts) {
    if (mount.mounted === null) continue;
    parts.push(mount.mounted ? `${mount.path} mounted (${mount.fsType})` : `${mount.path} NOT mounted`);
  }
  if (lines.length === 0) parts.push('no app output');
  return `Diagnosis: ${parts.join('; ')}.`;
}

/**
 * A readiness failure with the machine's diagnosis attached. The message stays
 * the original one, so failure classification does not change; the summary is
 * added where the deployment error is stored.
 */
export class DiagnosedRuntimeError extends Error {
  constructor(readonly original: Error, readonly diagnosis: string) {
    super(original.message, { cause: original });
    this.name = original.name;
  }
}

/** The diagnosis summary a failure carries, if any. */
export function diagnosisOf(error: unknown): string | null {
  return error instanceof DiagnosedRuntimeError ? error.diagnosis : null;
}
