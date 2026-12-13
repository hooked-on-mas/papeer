/** The name offered when a note is created: "<資料名> のメモ" for an attached note, otherwise "無題のノート". */
export function defaultNoteTitle(ownerTitle: string | null, siblingTitles: readonly string[]): string {
  const base = ownerTitle === null ? '無題のノート' : `${ownerTitle.replace(/\.pdf$/i, '').trim() || '無題'} のメモ`;
  const taken = new Set(siblingTitles.map(title => title.trim()));
  if (!taken.has(base)) return base;
  for (let number = 2; ; number++) if (!taken.has(`${base} ${number}`)) return `${base} ${number}`;
}
