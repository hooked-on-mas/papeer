import { useId, useState, type RefObject } from 'react';
import { cn } from '@/lib/utils';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { normalizeLibraryText } from '../../library/query/LibraryQuerySession';
import { APPEND_NEARNESS, type AppendDestination, type AppendNearness } from './appendDestinations';

const HEADINGS: Record<AppendNearness, string> = { own: 'この文献のノート', cited: 'この文献を引用しているノート', folder: '同じフォルダーのノート', other: 'ほかのノート' };
/** From this many notes on, a name can be typed; and from this many, those with no relation to the paper wait behind a button. */
const SEARCH_FROM = 8, FOLD_FROM = 4;

/** Every note a quote can go to, in groups by how near each is to the paper. */
export function NoteDestinationList({ notes, value, disabled, listRef, onChange }: {
  notes: readonly AppendDestination[]; value: string; disabled: boolean; listRef: RefObject<HTMLDivElement | null>; onChange(id: string): void;
}) {
  const name = useId();
  const [query, setQuery] = useState(''), [unfolded, setUnfolded] = useState(false);
  const words = normalizeLibraryText(query).split(/\s+/u).filter(Boolean);
  const found = notes.filter(note => { const text = normalizeLibraryText(`${note.title}\n${note.detail}`); return words.every(word => text.includes(word)); });
  const groups = APPEND_NEARNESS.map(near => ({ near, notes: found.filter(note => note.near === near) })).filter(group => group.notes.length > 0);
  const folds = !unfolded && !words.length && notes[0]?.near !== 'other' && !notes.some(note => note.near === 'other' && note.id === value);
  return <div className="space-y-2">
    {notes.length >= SEARCH_FROM && <Input type="search" aria-label="追加先のノートを探す" placeholder="ノートや文献の名前で探す" value={query} disabled={disabled}
      onChange={event => setQuery(event.target.value)} />}
    <div ref={listRef} role="radiogroup" aria-label="追加先のノート" className="max-h-[min(18rem,38vh)] space-y-3 overflow-y-auto rounded-md border bg-card p-2">
      {groups.map(group => group.near === 'other' && folds && group.notes.length >= FOLD_FROM
        ? <Button key={group.near} type="button" variant="ghost" size="sm" className="w-full justify-start text-muted-foreground" disabled={disabled}
          onClick={() => setUnfolded(true)}>ほかのノートも見る（{group.notes.length}件）</Button>
        : <div key={group.near} role="group" aria-label={HEADINGS[group.near]}>
          <div className="px-2 pb-1 text-xs font-medium text-muted-foreground">{HEADINGS[group.near]}</div>
          {group.notes.map(note => <label key={note.id} className={cn('flex min-h-9 cursor-pointer items-start gap-2.5 rounded-md px-2 py-1.5 touch:min-h-11 touch:py-2.5',
            note.id === value ? 'bg-accent' : 'hover:bg-foreground/6', disabled && 'cursor-default opacity-60')}>
            <input type="radio" name={name} value={note.id} checked={note.id === value} disabled={disabled} className="mt-0.5 size-4 shrink-0 accent-primary"
              aria-label={note.detail ? `${note.title}（${note.detail}）` : note.title} onChange={() => onChange(note.id)} />
            <span className="min-w-0 flex-1 leading-snug">
              <span className="block [overflow-wrap:anywhere]">{note.title}</span>
              {note.detail && <span className="line-clamp-1 text-xs text-muted-foreground">{note.detail}</span>}
            </span>
          </label>)}
        </div>)}
      {!groups.length && <p role="status" className="px-2 py-1 text-xs text-muted-foreground">当てはまるノートがありません。</p>}
    </div>
  </div>;
}
