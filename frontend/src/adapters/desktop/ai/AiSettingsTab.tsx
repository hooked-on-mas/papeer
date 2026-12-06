/** AI connection and prompts, saved by the sidecar on this PC (not synced). */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { NativeSelect } from '../../../components/ui/native-select';
import { aiJson, type AiSettings, type ProviderOption, type ProviderSpec } from './aiApi.ts';
import { aiJobs } from './aiJobs.ts';

const PROMPT_LABELS: Record<string, string> = {
  translation: '翻訳', translation_fallback: '翻訳（フォールバック）', translation_recovery: '翻訳（再試行）',
  summary_notes: '要約（ノート作成）', summary_article: '要約（記事）',
};
const CONCURRENCY = [[0, '自動'], [1, '1（1件ずつ）'], [2, '2'], [3, '3'], [4, '4'], [6, '6'], [8, '8']] as const;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function AiSettingsTab({ active }: { active: boolean }) {
  const [providers, setProviders] = useState<ProviderSpec[]>([]);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [models, setModels] = useState<ProviderOption[]>([]), [efforts, setEfforts] = useState<ProviderOption[]>([]);
  const [prompts, setPrompts] = useState<Record<string, string>>({}), [savedPrompts, setSavedPrompts] = useState<Record<string, string>>({});
  const [defaults, setDefaults] = useState<Record<string, string>>({});
  const [prompt, setPrompt] = useState('translation');
  const [notice, setNotice] = useState(''), [error, setError] = useState('');
  const check = useSyncExternalStore(aiJobs.subscribe, aiJobs.getSnapshot).get('check');

  const load = useCallback(async () => {
    const [list, saved, texts, builtin] = await Promise.all([aiJson<ProviderSpec[]>('/api/providers'), aiJson<AiSettings>('/api/settings'),
      aiJson<Record<string, string>>('/api/prompts'), aiJson<Record<string, string>>('/api/prompts/defaults')]);
    setProviders(list); setSettings(saved); setPrompts(texts); setSavedPrompts(texts); setDefaults(builtin);
  }, []);
  const loaded = !!settings;
  useEffect(() => { if (active && !loaded) void load().catch(reason => setError(message(reason))); }, [active, loaded, load]);

  const provider = settings?.provider ?? '';
  const spec = providers.find(value => value.id === provider);
  const options = settings?.provider_options?.[provider] ?? {};
  const cliPath = spec?.kind === 'cli' ? options.cli_path ?? '' : null;
  const model = settings?.model ?? '';
  // Listing runs the CLI, so wait until the path stops changing.
  useEffect(() => {
    let alive = true;
    setModels([]); setEfforts([]);
    if (!active || !spec) return;
    const timer = setTimeout(() => {
      const path = cliPath === null ? '' : `cli_path=${encodeURIComponent(cliPath)}`;
      void aiJson<ProviderOption[]>(`/api/providers/${spec.id}/models?${path}`).then(value => { if (alive) setModels(value); }).catch(() => {});
      void aiJson<ProviderOption[]>(`/api/providers/${spec.id}/efforts?model=${encodeURIComponent(model)}&${path}`)
        .then(value => { if (alive) setEfforts(value); }).catch(() => {});
    }, 500);
    return () => { alive = false; clearTimeout(timer); };
  }, [active, spec, cliPath, model]);

  if (!settings) return error ? <p role="alert" className="text-destructive">{error}</p> : <p role="status">読み込んでいます…</p>;

  const change = (fields: Partial<AiSettings>) => { setNotice(''); setSettings({ ...settings, ...fields }); };
  const changeOption = (key: string, value: string) => change({ provider_options: { ...settings.provider_options, [provider]: { ...options, [key]: value } } });
  // Each connection keeps its own model and effort, so switching back restores them.
  const withCurrent = () => ({ ...settings.provider_options, [provider]: { ...options, model: settings.model, reasoning_effort: settings.reasoning_effort } });
  const chooseProvider = (id: string) => {
    const all = withCurrent();
    change({ provider: id, provider_options: all, model: all[id]?.model ?? '', reasoning_effort: all[id]?.reasoning_effort ?? '' });
  };
  const values = () => ({ provider, model: settings.model.trim(), reasoning_effort: settings.reasoning_effort,
    provider_options: withCurrent(), api_key: (settings.api_key ?? '').trim() });
  const attempt = (action: () => Promise<unknown>) => { setError(''); setNotice(''); void action().catch(reason => setError(message(reason))); };
  const save = () => attempt(async () => {
    await aiJson('/api/settings', 'PUT', { ...values(), translation_concurrency: settings.translation_concurrency });
    const changed = Object.fromEntries(Object.entries(prompts).filter(([name, text]) => savedPrompts[name] !== text)
      .map(([name, text]) => [name, text.trim() === (defaults[name] ?? '').trim() ? '' : text]));
    if (Object.keys(changed).length) await aiJson('/api/prompts', 'PUT', changed);
    await load(); setNotice('保存しました。');
  });
  const login = () => attempt(async () => { setNotice((await aiJson<{ message: string }>('/api/providers/login', 'POST', values())).message); });
  const test = () => attempt(() => aiJobs.start('check', 'check', () => aiJson<{ job_id: string }>('/api/providers/check', 'POST', values())));
  const promptNames = Object.keys(PROMPT_LABELS).filter(name => name in prompts);

  return <div className="space-y-3">
    <label className="block space-y-1"><span>接続先</span>
      <NativeSelect aria-label="接続先" value={provider} onChange={event => chooseProvider(event.target.value)}>
        {!spec && <option value={provider}>接続先を選んでください</option>}
        {providers.map(value => <option key={value.id} value={value.id}>{value.label}</option>)}
      </NativeSelect>
      {spec && <span className="block text-xs text-muted-foreground">{spec.description}</span>}
    </label>
    {spec?.fields.map(field => <label key={field.key} className="block space-y-1"><span>{field.label}</span>
      <Input value={options[field.key] ?? ''} placeholder={field.placeholder} onChange={event => changeOption(field.key, event.target.value)} />
      {field.hint && <span className="block text-xs text-muted-foreground">{field.hint}</span>}
    </label>)}
    {spec?.needs_api_key && <label className="block space-y-1"><span>API キー</span>
      <Input type="password" autoComplete="off" value={settings.api_key ?? ''} onChange={event => change({ api_key: event.target.value })} />
      <span className="block text-xs text-muted-foreground">保存されず、アプリの終了時に破棄されます。環境変数 PAPEER_API_KEY でも指定できます。</span>
    </label>}
    <label className="block space-y-1"><span>モデル</span>
      <Input value={model} list="papeer-ai-models" placeholder="空欄なら接続先の既定値" onChange={event => change({ model: event.target.value })} />
      <datalist id="papeer-ai-models">{models.map(value => <option key={value.id} value={value.id}>{value.name}</option>)}</datalist>
    </label>
    {efforts.length > 1 && <label className="block space-y-1"><span>推論の強さ</span>
      <NativeSelect aria-label="推論の強さ" value={efforts.some(value => value.id === settings.reasoning_effort) ? settings.reasoning_effort : efforts[0].id}
        onChange={event => change({ reasoning_effort: event.target.value })}>
        {efforts.map(value => <option key={value.id} value={value.id}>{value.name}</option>)}
      </NativeSelect>
    </label>}
    <label className="block space-y-1"><span>翻訳の同時実行</span>
      <NativeSelect aria-label="翻訳の同時実行" value={settings.translation_concurrency} onChange={event => change({ translation_concurrency: Number(event.target.value) })}>
        {CONCURRENCY.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </NativeSelect>
    </label>
    <div className="flex flex-wrap gap-2">
      {spec?.needs_login && <Button type="button" variant="outline" onClick={login}>ログイン</Button>}
      <Button type="button" variant="outline" disabled={!spec || check?.running} onClick={test}>{check?.running ? '確認中…' : '接続を確認'}</Button>
    </div>
    {check && !check.running && <p role="status" className={check.error ? 'whitespace-pre-wrap text-destructive' : 'whitespace-pre-wrap'}>{check.error || String(check.result ?? '')}</p>}
    <details>
      <summary className="cursor-pointer">プロンプト</summary>
      <div className="mt-2 flex gap-2">
        <NativeSelect aria-label="プロンプトの種類" value={prompt} onChange={event => setPrompt(event.target.value)}>
          {promptNames.map(name => <option key={name} value={name}>{PROMPT_LABELS[name]}</option>)}
        </NativeSelect>
        <Button type="button" variant="outline" onClick={() => setPrompts({ ...prompts, [prompt]: defaults[prompt] ?? '' })}>既定に戻す</Button>
      </div>
      <textarea aria-label="プロンプト本文" className="mt-2 h-48 w-full rounded-lg border bg-background p-2 font-mono text-xs"
        value={prompts[prompt] ?? ''} onChange={event => setPrompts({ ...prompts, [prompt]: event.target.value })} />
    </details>
    <p className="text-xs text-muted-foreground">翻訳・要約を実行すると、対象の本文が選んだ接続先へ送られます。</p>
    <Button type="button" onClick={save}>設定を保存</Button>
    {notice && <p role="status" className="whitespace-pre-wrap">{notice}</p>}
    {error && <p role="alert" className="whitespace-pre-wrap text-destructive">{error}</p>}
  </div>;
}
