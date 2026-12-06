/** Turn the engine's article.md into a library Markdown note: library images and clickable citations. */
import { markdownCitationLink, type CitationTarget } from '../../../runtime/markdown/markdownCitations.ts';
import { formatMarkdownImageUri } from '../../../runtime/markdown/markdownImages.ts';
import type { MarkdownImageResource } from '../../../runtime/edits/contracts.ts';

const IMAGE = /(!\[[^\]]*\]\()(?:\.\/)?media\/([^)\s?#]+)\)/g;
const CITATION = /\[([^\]]*)\]\(papeer:\/\/([0-9a-f]{32})\/(\d+)\)/g;
const LEFTOVER = /\[([^\]]*)\]\(papeer:\/\/[0-9a-f]{32}\/[^)]*\)/g;

export const summaryImageNames = (article: string) => [...new Set([...article.matchAll(IMAGE)].map(match => match[2]))];

export function rewriteSummary(article: string, options: {
  /** The id the engine wrote into its citations. */
  paperKey: string;
  images: ReadonlyMap<string, MarkdownImageResource>;
  citation(pageNumber: number): CitationTarget | null;
}): string {
  return article
    .replace(IMAGE, (all, head: string, name: string) => {
      const image = options.images.get(name);
      return image ? `${head}${formatMarkdownImageUri(image)})` : all;
    })
    .replace(CITATION, (_all, label: string, key: string, page: string) => {
      const target = key === options.paperKey ? options.citation(Number(page)) : null;
      return target ? markdownCitationLink(target, label) : label;
    })
    .replace(LEFTOVER, '$1');
}
