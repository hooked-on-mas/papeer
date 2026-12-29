"""Table of the Drive files a device has already received (docs/restructure-cli.md 4.10).

One row per file of a Drive library's edit folder: the header the listing gave (it carries `version`),
the SHA-256 of the normalized envelope (the immutable-file anchor), and `applied`, which is only ever
raised after the repository accepted what the file carried. A row is progress, never permission: every
pass still verifies the live descriptor and folder before it uses one. Rows belong to one scope
(account, library, epoch) and one folder; a row of another folder or epoch of the same library is stale.

The table is created by `upgrade_provider_metadata` (every connect) and, for a database the upgrade has
not reached yet, by the first pass; `assert_provider_schema` checks it only when it exists, so a library
from before this table still opens (offline, without a connect).
"""
from papeer.store.model import reject

TABLE = 'canonical_provider_received'
COLUMNS = ('owner', 'library', 'scope', 'folder_id', 'file_id', 'kind', 'header', 'digest', 'applied', 'body')
PRIMARY = ('owner', 'scope', 'folder_id', 'file_id')

# applied: 0 not yet accepted by the repository, 1 accepted and nothing is owed, 2 accepted by a receive-only
# pass (it is still to be noted in the repository as imported here, so a sending pass hands the file over again).
APPLIED_NO, APPLIED_YES, APPLIED_RECEIPT_OWED = 0, 1, 2

CREATE = ('CREATE TABLE IF NOT EXISTS ' + TABLE + ' (owner TEXT NOT NULL, library TEXT NOT NULL, scope TEXT NOT NULL, folder_id TEXT NOT NULL, '
          'file_id TEXT NOT NULL, kind TEXT NOT NULL, header TEXT NOT NULL, digest TEXT NOT NULL, applied INTEGER NOT NULL, body TEXT, '
          'PRIMARY KEY(owner,scope,folder_id,file_id))')


def assert_received_schema(db):
    """The table is optional (older libraries); when it is there it must be exactly this one."""
    info = db.execute('PRAGMA table_info("' + TABLE + '")').fetchall()
    if not info: return
    primary = tuple(row[1] for row in sorted((row for row in info if row[5]), key=lambda row: row[5]))
    if tuple(row[1] for row in info) != COLUMNS or primary != PRIMARY: reject('provider-schema-invalid')


def ensure_received_table(db):
    db.execute(CREATE)
    assert_received_schema(db)
