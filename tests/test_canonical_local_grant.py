from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sqlite3
import threading
import pytest
from papeer.store.bootstrap.canonical_local_grant import assert_local_owner_grant
from papeer.store.bootstrap.canonical_local_grant_sqlite import discover_local_grant, provision_local_grant
from papeer.store.contracts import validate_canonicallocalownergrant

FIXTURE = json.loads((Path(__file__).parent / 'fixtures/canonical-local-owner-grant.json').read_text(encoding='utf8'))

def test_wire_fixture():
    assert_local_owner_grant(FIXTURE['valid'])
    validate_canonicallocalownergrant(FIXTURE['valid'])
    for value in FIXTURE['invalid']:
        with pytest.raises(ValueError): assert_local_owner_grant(value)
        with pytest.raises(ValueError): validate_canonicallocalownergrant(value)

def test_discovery_is_readonly_and_concurrent_provision_converges(tmp_path):
    path = tmp_path / 'canonical.sqlite3'
    assert discover_local_grant(path) == {'status':'setup-required','reason':'absent'}
    assert not path.exists()
    with sqlite3.connect(path) as db: db.execute('CREATE TABLE edit_roots(scope TEXT)')
    before = path.read_bytes()
    assert discover_local_grant(path) == {'status':'setup-required','reason':'schema-upgrade'}
    assert path.read_bytes() == before
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: provision_local_grant(path), range(2)))
    assert results[0] == results[1]
    assert discover_local_grant(path) == {'status':'ready','grant':results[0]}

def test_a_database_in_use_is_busy_and_not_damaged(tmp_path, monkeypatch):
    """While a sync opens and closes the WAL database a reader gets SQLITE_BUSY or SQLITE_BUSY_RECOVERY for a moment."""
    path = tmp_path / 'canonical.sqlite3'
    grant = provision_local_grant(path)
    class Busy(sqlite3.OperationalError):
        sqlite_errorcode = sqlite3.SQLITE_BUSY_RECOVERY
    real, waited = sqlite3.connect, []
    def connect(*args, **options):
        waited.append(options['timeout'])
        raise Busy('database is locked')
    monkeypatch.setattr(sqlite3, 'connect', connect)
    assert discover_local_grant(path) == {'status':'blocked','reason':'database-busy'}
    assert waited[0] > 0
    monkeypatch.setattr(sqlite3, 'connect', real)
    # A lock that is given back while the reader waits is not even noticed.
    holder = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
    holder.execute('BEGIN EXCLUSIVE')
    release = threading.Timer(0.3, lambda: (holder.execute('COMMIT'), holder.close()))
    release.start()
    assert discover_local_grant(path) == {'status':'ready','grant':grant}
    release.join()

def test_corruption_and_ungranted_state_never_provision(tmp_path):
    path = tmp_path / 'canonical.sqlite3'
    grant = provision_local_grant(path)
    with sqlite3.connect(path) as db: db.execute("UPDATE canonical_local_owner_grants SET payload='{}'")
    before = path.read_bytes()
    assert discover_local_grant(path)['status'] == 'recovery-required'
    with pytest.raises(ValueError): provision_local_grant(path)
    assert path.read_bytes() == before
    other = tmp_path / 'existing.sqlite3'
    with sqlite3.connect(other) as db:
        db.execute('CREATE TABLE edit_roots(scope TEXT)'); db.execute("INSERT INTO edit_roots VALUES ('legacy')")
    before = other.read_bytes()
    assert discover_local_grant(other)['reason'] == 'ungranted-canonical-state'
    with pytest.raises(ValueError): provision_local_grant(other)
    assert other.read_bytes() == before
    assert grant['namespaceId']
