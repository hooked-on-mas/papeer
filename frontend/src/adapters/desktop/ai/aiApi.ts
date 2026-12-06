/** The sidecar's AI endpoints (PC only). The Web build never imports this directory. */
import { authToken, backendUrl } from '../../../api/connection';

export type AiSourceStatus = {
  cached: boolean; page_count: number | null;
  translation: { translated_pages: number[]; pdf_sha256: string } | null;
  summary: { article_sha256: string } | null;
};
export type AiKind = 'translate' | 'article' | 'check';
export type AiJob = {
  job_id: string; paper_id: string | null; kind: string; message: string; done: number | null; total: number | null;
  running: boolean; cancelled: boolean; result: unknown; error: string | null;
};
export type ProviderSpec = { id: string; label: string; description: string; kind: 'cli' | 'http'; needs_login: boolean; needs_api_key: boolean;
  fields: { key: string; label: string; placeholder: string; hint: string }[] };
export type ProviderOption = { id: string; name: string };
export type AiSettings = { provider: string; model: string; reasoning_effort: string; timeout_seconds: number; translation_concurrency: number;
  provider_options: Record<string, Record<string, string>>; api_key: string | null };

export async function aiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const token = authToken();
  const response = await fetch(backendUrl(path), { ...init, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers } });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { detail?: unknown } | null;
    throw new Error(typeof body?.detail === 'string' ? body.detail : `処理できませんでした（${response.status}）。`);
  }
  return response;
}
export const aiJson = async <T>(path: string, method = 'GET', body?: unknown): Promise<T> => (await aiFetch(path, body === undefined ? { method }
  : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<T>;

const source = (sha: string) => `/api/ai/sources/${sha}`;
export const sourceStatus = (sha: string) => aiJson<AiSourceStatus>(source(sha));
export const uploadSource = async (sha: string, bytes: Uint8Array) => {
  await aiFetch(source(sha), { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: Uint8Array.from(bytes) });
};
export const startTranslate = (sha: string, body: { pages?: string }) => aiJson<{ job_id: string }>(`${source(sha)}/translate`, 'POST', body);
export const startSummary = (sha: string, body: { pages?: string; full_document?: boolean }) => aiJson<{ job_id: string }>(`${source(sha)}/summary`, 'POST', body);
export const translatedPdf = async (sha: string) => new Uint8Array(await (await aiFetch(`${source(sha)}/translated.pdf`)).arrayBuffer());
export const summaryText = (sha: string) => aiJson<{ content: string; article_sha256: string }>(`${source(sha)}/summary`);
export const summaryImage = async (sha: string, name: string) => new Uint8Array(await (await aiFetch(`${source(sha)}/media/${encodeURIComponent(name)}`)).arrayBuffer());
export const getJobs = () => aiJson<AiJob[]>('/api/jobs');
export const getJob = (id: string) => aiJson<AiJob>(`/api/jobs/${id}`);
export const cancelJob = (id: string) => aiJson<unknown>(`/api/jobs/${id}/cancel`, 'POST');
