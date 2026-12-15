from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
import pymupdf as fitz
from tools.review_fresh_layout import review
from test_workflow import FakeProvider, FIXTURE


class FreshReviewTests(unittest.TestCase):
    def test_a_sentence_across_pages_is_reviewed_with_both_pages(self):
        with tempfile.TemporaryDirectory() as temporary:
            root=Path(temporary); folder=root/'papers'/('a'*32)
            folder.mkdir(parents=True)
            with fitz.open() as pdf:
                pdf.new_page().insert_text((40,700),'The proposed approach applies to the following')
                pdf.new_page().insert_text((40,70),'class of systems under these assumptions.')
                pdf.save(folder/'original.pdf')
            fake=FakeProvider()
            with patch('tools.review_fresh_layout.create_provider',return_value=fake):
                manifest=review(root/'papers',root/'review',1,1,['aaaa:2'])
            self.assertEqual({r['page'] for r in manifest['results']},{1,2})
            self.assertEqual(fake.calls,1)

    def test_every_review_translates_original_and_ignores_stale_outputs(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            folder = root / 'papers' / ('a' * 32)
            folder.mkdir(parents=True)
            shutil.copyfile(FIXTURE, folder / 'original.pdf')
            for name in ('translated.pdf', 'translation-cache.json', 'document.json'):
                (folder / name).write_bytes(b'invalid stale data')
            fake = FakeProvider()
            with patch('tools.review_fresh_layout.create_provider', return_value=fake):
                first = review(root / 'papers', root / 'first', 1, 1, ['aaaa:1'])
                calls = fake.calls
                self.assertGreater(calls, 0)
                second = review(root / 'papers', root / 'second', 1, 1, ['aaaa:1'])
                self.assertGreater(fake.calls, calls)
                with self.assertRaises(FileExistsError):
                    review(root / 'papers', root / 'first', 1, 1, ['aaaa:1'])
            self.assertTrue(first['fresh_translation'])
            self.assertEqual(first['results'][0]['source_sha256'], second['results'][0]['source_sha256'])
            self.assertEqual((folder / 'translation-cache.json').read_bytes(), b'invalid stale data')
