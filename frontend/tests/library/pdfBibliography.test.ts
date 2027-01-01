import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pdfBibliography, type PdfStatement } from '../../src/features/library/pdfBibliography.ts';

const items = (page: string) => page.split('\n').map(str => ({ str, transform: [10, 0, 0, 10, 0, 0], hasEOL: true }));
const read = (page: string, xmp: Record<string, unknown> = {}, info: PdfStatement['info'] = {}, title?: string) => pdfBibliography({ info, xmp: name => xmp[name], firstPageItems: items(page), title });

test('the bibliography comes from what the publisher put into the file', () => {
  assert.deepEqual(read('Automation in Construction 87 (2018) 60–73\nHan-Seong Gwaka, Jongwon Seob\nhttps://doi.org/10.1016/j.autcon.2017.12.010', {
    'dc:creator': ['Han-Seong Gwak', 'Jongwon Seo'], 'prism:doi': '10.1016/j.autcon.2017.12.010', 'prism:publicationname': 'Automation in  Construction', 'prism:coverdisplaydate': 'March 2018' }),
  { author: 'Han-Seong Gwak', year: '2018', venue: 'Automation in Construction', doi: '10.1016/j.autcon.2017.12.010' });
  assert.deepEqual(read('arXiv:2101.00001v2  [cs.LG]  4 Jan 2021\nA title\nAs in arXiv:1706.03762 [5]'), { arxiv_id: '2101.00001', year: '2021' });
});

test('an author is taken only when the first page prints the name too', () => {
  const author = (Author: unknown, page: string, creator?: unknown) => read(page, { 'dc:creator': creator }, { Author }).author;
  assert.equal(author('N-Yabuki', 'Automated Pile Transfer\nEric Halbach1, Antti Kolu2'), undefined);
  assert.equal(author('user', 'What a user sees'), undefined);
  assert.equal(author('Jane Smith; John Doe', 'JANE SMITH and JOHN DOE'), 'Jane Smith');
  // A name given alone may be of any of the authors, so it has to be the first one after the title.
  const alone = (Author: string, names: string) => read(`Path planning*\n${names}`, {}, { Author }, 'Path Planning').author;
  assert.equal(alone('Smith, Jane', 'Jane Smith'), 'Jane Smith');
  assert.equal(alone('Jörg Müller', 'J¨org M¨uller1, Jane Smith2'), 'Jörg Müller');
  assert.equal(alone('Ken Tanaka', 'Taro Yamada, Hanako Sato and Ken Tanaka'), undefined);
  assert.equal(author('Ken Tanaka', 'Ken Tanaka'), undefined);
  assert.equal(author('山田太郎、佐藤花子', '山田 太郎　佐藤 花子'), '山田太郎');
  assert.equal(author('Windows User', 'Jane Smith', 'Jane Smith, John Doe, Ann Lee'), 'Jane Smith');
  assert.equal(author(undefined, 'Jane Smith'), undefined);
});

test('the year is the one of the issue, never one of the work it cites or of the file', () => {
  const year = (page: string, xmp?: Record<string, unknown>, info?: PdfStatement['info']) => read(page, xmp, info).year;
  const journal = { 'prism:publicationname': 'Automation in Construction', 'dc:description': 'Automation in Construction, 21 (2011) 132-147. doi:10.1016/j.autcon.2011.05.021' };
  assert.equal(year('Automation in Construction 21 (2012) 132–147\n© 2011 Elsevier', journal), '2012');
  assert.equal(year('no head here', journal), '2011');
  assert.equal(year('Optim Eng (2018) 19:1003–1030\nPublished online: 1 June 2017'), '2018');
  assert.equal(year('Auton Robot (2011) 30: 157–177\n© Springer Science+Business Media, LLC 2010'), '2011');
  assert.equal(year('mixed as in Lee (2014) 2: 1 by weight\n© 2020 Elsevier'), '2020');
  assert.equal(year('Robotica (2015) volume 33, pp. 209–224. © Cambridge University Press 2014'), '2015');
  assert.equal(year('Int. J. Robust. Nonlinear Control 2014; 24:2458–2472\nCopyright © 2013 John Wiley & Sons'), '2014');
  assert.equal(year('Computers and Structures 84 (2006) 1589–1603\n© 2005 Elsevier Ltd.'), '2006');
  assert.equal(year('IEEE TRANSACTIONS ON ROBOTICS, VOL. 26, NO. 1, FEBRUARY 2010\n© 2009 IEEE'), '2010');
  const template = 'JOURNAL OF LATEX CLASS FILES, VOL. 14, NO. 8, AUGUST 2015\nA title';
  assert.deepEqual([year(template), year(`${template}\n© 2023 IEEE`), year(`${template}\narXiv:2303.00943v1 [cs.RO] 2 Mar 2023`)], [undefined, '2023', '2023']);
  assert.equal(year('arXiv:2303.00943v1 [cs.RO] 2 Mar 2023\n[1] J. Roy, Automatica 46 (2010) 317–339'), '2023');
  assert.equal(year('IEEE ROBOTICS AND AUTOMATION LETTERS, VOL. 9, NO. 2, FEBRUARY 2024\narXiv:2303.00943v3 [cs.RO] 2 Jan 2024'), '2024');
  assert.equal(year('[3] J. Roy, Automatica 46 (2010) 317–339\n[4] K. Doe, Automatica 48 (2012) 1–9\n© 2015 IEEE'), '2015');
  assert.equal(year('To cite this article: Jane Smith (2026) A title,\nAdvanced Robotics\n© 2025 Informa'), '2026');
  assert.equal(year('978-1-4673/15/$31.00 ©2015 IEEE'), '2015');
  assert.equal(year('Published online: 5 August 2016'), '2016');
  assert.equal(year('We follow a method published in 2012 (Smith, 2009).\nDownloaded on October 24,2026', { 'xmp:createdate': '2019-01-01' }), undefined);
});

test('a DOI on the page is taken only when it can be no other paper\'s', () => {
  const doi = (page: string) => read(page).doi;
  assert.equal(doi('doi: 10.1145/3292500.3330701, see also 10.9999/other'), '10.1145/3292500.3330701');
  assert.equal(doi('DOI: 10.1080/ABC.2024\nhttps://doi.org/10.1080/abc.2024.'), '10.1080/ABC.2024');
  assert.equal(doi('[1] doi:10.1000/one\n[2] doi:10.1000/two'), undefined);
  assert.equal(doi('https://doi.org/10.1016/j.autcon.\n2011.05.021'), undefined);
  assert.equal(doi('doi:10.1000/one\nCode is available at https://doi.org/10.5281/zenodo.1234567'), '10.1000/one');
  assert.equal(doi('arXiv:2101.00001v2 [cs.LG] 4 Jan 2021\n1 See https://doi.org/10.1000/another'), undefined);
  assert.deepEqual(read('https://doi.org/10.48550/arXiv.2303.08774'), { doi: '10.48550/arXiv.2303.08774', arxiv_id: '2303.08774', year: '2023' });
});
