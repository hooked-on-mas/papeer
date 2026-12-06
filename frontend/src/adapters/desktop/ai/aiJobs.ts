/** Running and finished AI jobs, kept outside React so leaving a document does not lose them. */
import { cancelJob, getJob, getJobs, type AiJob, type AiKind } from './aiApi.ts';

export type AiJobState = Readonly<{
  kind: AiKind; jobId: string | null; message: string; done: number | null; total: number | null;
  running: boolean; cancelled: boolean; error: string; result: unknown;
  /** The finished result was already registered (or tried once) automatically. */
  handled: boolean;
  /** The document the user started it from. Only that one registers the result by itself. */
  owner: string | null;
}>;

let jobs: ReadonlyMap<string, AiJobState> = new Map();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

function put(key: string, state: AiJobState) {
  jobs = new Map(jobs).set(key, state); listeners.forEach(listener => listener());
}
const blank = (kind: AiKind, owner: string | null = null): AiJobState => ({ kind, owner, jobId: null, message: '', done: null, total: null, running: true, cancelled: false, error: '', result: null, handled: false });
const update = (key: string, job: AiJob) => {
  const previous = jobs.get(key); if (!previous || previous.jobId !== job.job_id) return;
  put(key, { ...previous, message: job.message, done: job.done, total: job.total, running: job.running,
    cancelled: job.cancelled, error: job.error ?? '', result: job.result });
};

function schedule() {
  if (timer !== undefined || ![...jobs.values()].some(job => job.running && job.jobId)) return;
  timer = setTimeout(async () => {
    await Promise.all([...jobs].filter(([, job]) => job.running && job.jobId).map(async ([key, job]) => {
      try { update(key, await getJob(job.jobId!)); }
      catch (error) {
        const current = jobs.get(key);
        if (current?.jobId === job.jobId) put(key, { ...current, running: false, error: error instanceof Error ? error.message : String(error) });
      }
    }));
    timer = undefined; schedule();
  }, 1000);
}

export const aiJobs = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  getSnapshot: () => jobs,
  /** One job per key (a source's sha256, or 'check'). `prepare` may upload the source before starting. */
  async start(key: string, kind: AiKind, prepare: () => Promise<{ job_id: string }>, owner: string | null = null) {
    if (jobs.get(key)?.running) return;
    put(key, { ...blank(kind, owner), message: '準備しています…' });
    try {
      const { job_id } = await prepare();
      put(key, { ...blank(kind, owner), jobId: job_id, message: '開始しました…' }); schedule();
    } catch (error) {
      put(key, { ...blank(kind, owner), running: false, handled: true, error: error instanceof Error ? error.message : String(error) });
    }
  },
  /** Find a job the sidecar is still running for this source (after the window reloads). */
  async adopt(key: string) {
    if (jobs.get(key)?.running) return;
    const found = (await getJobs()).find(job => job.paper_id === key.slice(0, 32) && (job.kind === 'translate' || job.kind === 'article'));
    if (!found || jobs.get(key)?.running) return;
    put(key, { ...blank(found.kind as AiKind), jobId: found.job_id, message: found.message, done: found.done, total: found.total }); schedule();
  },
  async cancel(key: string) {
    const job = jobs.get(key);
    if (job?.running && job.jobId) await cancelJob(job.jobId).catch(() => {});
  },
  handled(key: string) {
    const job = jobs.get(key); if (job) put(key, { ...job, handled: true });
  },
};
