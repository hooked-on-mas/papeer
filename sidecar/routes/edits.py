"""Authenticated I/O for shared edit repositories. No UI or operation semantics here."""
import base64
from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from papeer.core.edit_repository import SqliteEditRepository
from papeer.core.edit_drive import DriveEditStorage
from sidecar import deps
from sidecar.canonical_host import authority

router = APIRouter(prefix="/api/edits", dependencies=[Depends(deps.verify_token)])


class Scope(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    accountId: str = Field(min_length=1, max_length=200)
    libraryId: str = Field(pattern=r"^[0-9a-f-]{36}$")
    epoch: str = Field(min_length=1, max_length=200)


class ReadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    targetId: str


class InitializeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    root: dict


class CheckpointRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    checkpoint: dict


class DatasetRequest(CheckpointRequest):
    manifest: dict


class DatasetControlRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    record: dict
    expectedId: str | None


class IntentRequest(ReadRequest):
    record: dict | None
    expectedId: str | None


class CommitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    batch: dict
    history: dict | None = None


class PublishRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    publication: dict
    history: dict | None = None


class ResourceReadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    resourceId: str


class ResourceWriteRequest(ResourceReadRequest):
    sha256: str
    mediaType: str
    dataBase64: str
    expected: dict | None = None


class ReceiveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    batches: list[dict] = Field(max_length=1000)


class ReceivePublicationsRequest(ReceiveRequest):
    publications: list[dict] = Field(max_length=1000)


class ReceiveRecordsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    records: list[dict]


class ReceiptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    batchId: str
    peerId: str | None = None


class DriveLeaseRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: Scope
    folderId: str = Field(pattern=r"^[A-Za-z0-9_-]+$", max_length=200)


class DriveRequest(DriveLeaseRequest):
    leaseId: str = Field(min_length=1, max_length=200)


class DriveReadRequest(DriveRequest):
    fileId: str = Field(pattern=r"^[A-Za-z0-9_-]+$", max_length=200)


class DriveWriteRequest(DriveRequest):
    editId: str = Field(pattern=r"^[0-9a-f-]{36,73}$")
    value: dict


class DriveResourceRequest(DriveRequest):
    metadata: dict


class DriveResourceReadRequest(DriveResourceRequest):
    blobId: str = Field(pattern=r"^[A-Za-z0-9_-]+$", max_length=200)


class DriveResourceWriteRequest(DriveResourceRequest):
    dataBase64: str


def drive_storage(body: DriveRequest):
    return DriveEditStorage(body.scope.model_dump(), body.folderId, lease_id=body.leaseId)


def canonical_access(authorization: str | None = Header(None), x_papeer_host_lease: str | None = Header(None), x_papeer_admission: str | None = Header(None)):
    return authority.bind_repository(authorization, x_papeer_host_lease, x_papeer_admission)


def repository(scope, access):
    return SqliteEditRepository(access, scope.model_dump())


def _reject_drive():
    raise HTTPException(403, 'provider-unconfigured')


def _deny_owner_operation():
    raise HTTPException(403, 'operation-denied')


@router.post("/initialize", dependencies=[Depends(_deny_owner_operation)])
def initialize(body: InitializeRequest, access=Depends(canonical_access)):
    try:
        repository(body.scope, access).initialize(body.root)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return {"status": "initialized"}


@router.post("/read")
def read(body: ReadRequest, access=Depends(canonical_access)):
    try:
        return repository(body.scope, access).read(body.targetId)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/commit")
def commit(body: CommitRequest, access=Depends(canonical_access)):
    return repository(body.scope, access).commit(body.batch, body.history)


@router.post("/publish")
def publish(body: PublishRequest, access=Depends(canonical_access)):
    return repository(body.scope, access).publish(body.publication, body.history)


@router.post("/store-resource")
def store_resource(body: ResourceWriteRequest, access=Depends(canonical_access)):
    try:
        data = base64.b64decode(body.dataBase64, validate=True)
        return repository(body.scope, access).store_resource(body.resourceId, body.sha256, body.mediaType, data, body.expected)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/read-resource")
def read_resource(body: ResourceReadRequest, access=Depends(canonical_access)):
    try:
        resource = repository(body.scope, access).read_resource(body.resourceId)
        return {"metadata": resource["metadata"], "dataBase64": base64.b64encode(resource["bytes"]).decode("ascii")} if resource else None
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/resource-metadata")
def resource_metadata(body: ResourceReadRequest, access=Depends(canonical_access)):
    try:
        return repository(body.scope, access).resource_metadata(body.resourceId)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/receive", dependencies=[Depends(_deny_owner_operation)])
def receive(body: ReceiveRequest, access=Depends(canonical_access)):
    try:
        repository(body.scope, access).receive(body.batches)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return {"status": "received"}


@router.post("/receipt")
def receipt(body: ReceiptRequest, access=Depends(canonical_access)):
    return repository(body.scope, access).receipt(body.batchId)


@router.post("/receive-publications", dependencies=[Depends(_deny_owner_operation)])
def receive_publications(body: ReceivePublicationsRequest, access=Depends(canonical_access)):
    try:
        repository(body.scope, access).receive_publications(body.publications, body.batches)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return {"status": "received"}


@router.post("/pending")
def pending(body: Scope, access=Depends(canonical_access)):
    return repository(body, access).pending()


@router.post("/pending-publications")
def pending_publications(body: Scope, access=Depends(canonical_access)):
    return repository(body, access).pending_publications()


@router.post("/acknowledge-upload", dependencies=[Depends(_deny_owner_operation)])
def acknowledge_upload(body: ReceiptRequest, access=Depends(canonical_access)):
    repository(body.scope, access).acknowledge(body.batchId)
    return {"status": "acknowledged"}


@router.post("/acknowledge-import", dependencies=[Depends(_deny_owner_operation)])
def acknowledge_import(body: ReceiptRequest, access=Depends(canonical_access)):
    if not body.peerId:
        raise HTTPException(422, "peerId is required")
    repository(body.scope, access).acknowledge(body.batchId, body.peerId)
    return {"status": "acknowledged"}


@router.post("/drive/lease", dependencies=[Depends(_reject_drive)])
def drive_lease(body: DriveLeaseRequest):
    storage = DriveEditStorage(body.scope.model_dump(), body.folderId)
    return {"leaseId": storage.drive.lease_id}


@router.post("/drive/files", dependencies=[Depends(_reject_drive)])
def drive_files(body: DriveRequest):
    return drive_storage(body).files()


@router.post("/drive/check-lease", dependencies=[Depends(_reject_drive)])
def drive_check_lease(body: DriveRequest):
    drive_storage(body).drive.assert_current()
    return {"status": "current"}


@router.post("/drive/read-json", dependencies=[Depends(_reject_drive)])
def drive_read_json(body: DriveReadRequest):
    return drive_storage(body).read_json(body.fileId)


@router.post("/drive/save-json", dependencies=[Depends(_reject_drive)])
def drive_save_json(body: DriveWriteRequest):
    drive_storage(body).upload_json(body.editId, body.value)
    return {"status": "uploaded"}


@router.post("/drive/read-resource", dependencies=[Depends(_reject_drive)])
def drive_read_resource(body: DriveResourceReadRequest):
    data = drive_storage(body).read_resource(body.metadata, body.blobId)
    return {"dataBase64": base64.b64encode(data).decode("ascii")}


@router.post("/drive/save-resource", dependencies=[Depends(_reject_drive)])
def drive_save_resource(body: DriveResourceWriteRequest):
    drive_storage(body).save_resource(body.metadata, base64.b64decode(body.dataBase64, validate=True))
    return {"status": "uploaded"}


@router.post("/checkpoint")
def checkpoint(body: Scope, access=Depends(canonical_access)):
    return repository(body, access).checkpoint()


@router.post("/datasets")
def datasets(body: Scope, access=Depends(canonical_access)):
    return repository(body, access).installed_datasets()


@router.post("/dataset-control")
def dataset_control(body: Scope, access=Depends(canonical_access)):
    return repository(body, access).dataset_control()


@router.post("/replace-dataset-control", dependencies=[Depends(_deny_owner_operation)])
def replace_dataset_control(body: DatasetControlRequest, access=Depends(canonical_access)):
    try:
        return repository(body.scope, access).replace_dataset_control(body.record, body.expectedId)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/install-dataset", dependencies=[Depends(_deny_owner_operation)])
def install_dataset(body: DatasetRequest, access=Depends(canonical_access)):
    try:
        repository(body.scope, access).install_dataset(body.manifest, body.checkpoint)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return {"status": "installed"}


@router.post("/install-checkpoint", dependencies=[Depends(_deny_owner_operation)])
def install_checkpoint(body: CheckpointRequest, access=Depends(canonical_access)):
    try:
        repository(body.scope, access).install_checkpoint(body.checkpoint)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return {"status": "installed"}


@router.post("/intent")
def read_intent(body: ReadRequest, access=Depends(canonical_access)):
    try:
        return repository(body.scope, access).read_intent(body.targetId)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/replace-intent")
def replace_intent(body: IntentRequest, access=Depends(canonical_access)):
    try:
        return repository(body.scope, access).replace_intent(body.targetId, body.record, body.expectedId)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/pending-intents")
def pending_intents(body: Scope, access=Depends(canonical_access)):
    try:
        return repository(body, access).pending_intents()
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.post("/receive-records", dependencies=[Depends(_deny_owner_operation)])
def receive_records(body: ReceiveRecordsRequest, access=Depends(canonical_access)):
    try:
        repository(body.scope, access).receive_records(body.records)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    return {"status": "received"}


@router.post("/pending-records")
def pending_records(body: Scope, access=Depends(canonical_access)):
    return repository(body, access).pending_records()
