export type FormulaPart = string | { tex: string };

const texDelimiters = {
  inline: ['$', '$'],
  display: ['$$', '$$'],
  none: ['', ''],
  parentheses: ['\\(', '\\)'],
  brackets: ['\\[', '\\]'],
} as const;
export type TexFormat = keyof typeof texDelimiters;

export function formatTex(parts: readonly FormulaPart[], format: TexFormat = 'inline'): string {
  const [open, close] = texDelimiters[format];
  return parts.map(part => typeof part === 'string' ? part : open + part.tex + close).join('');
}

// Remember the preferred dollar style on this device. A one-off paste into
// an equation editor shouldn't change the default for the next selection.
export type TexFormatPreference = {
  read(): 'inline' | 'display';
  write(value: 'inline' | 'display'): void;
};
