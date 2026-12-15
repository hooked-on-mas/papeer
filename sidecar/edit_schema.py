"""Publish the canonical edit wire schema in OpenAPI without coercing/stripping its payloads."""
from papeer.core.edit_contracts import contract_definitions


def add_edit_schemas(schema):
    components = schema["components"]["schemas"]

    def refs(value):
        if isinstance(value, list):
            return [refs(item) for item in value]
        if isinstance(value, dict):
            return {key: "#/components/schemas/Shared" + item.rsplit("/", 1)[1] if key == "$ref" else refs(item)
                    for key, item in value.items()}
        return value

    for name, definition in contract_definitions().items():
        components["Shared" + name] = refs(definition)

    def ref(name):
        return {"$ref": "#/components/schemas/Shared" + name}

    fields = {
        "initialize": {"root": ref("Snapshot")},
        "commit": {"batch": ref("EditBatch"), "history": {"anyOf": [ref("HistoryRecord"), {"type": "null"}]}},
        "publish": {"publication": ref("ContentPublication"), "history": {"anyOf": [ref("HistoryRecord"), {"type": "null"}]}},
        "receive": {"batches": {"type": "array", "maxItems": 1000, "items": ref("EditBatch")}},
        "receive-publications": {"batches": {"type": "array", "maxItems": 1000, "items": ref("EditBatch")},
                                 "publications": {"type": "array", "maxItems": 1000, "items": ref("ContentPublication")}},
        "receive-records": {"records": {"type": "array", "items": ref("EditRecord")}},
        "store-resource": {"expected": {"anyOf": [ref("ResourceMetadata"), {"type": "null"}]}},
        "install-checkpoint": {"checkpoint": ref("RepositoryCheckpoint")},
        "install-dataset": {"manifest": ref("DatasetManifest"), "checkpoint": ref("RepositoryCheckpoint")},
        "replace-dataset-control": {"record": ref("DatasetControlRecord"), "expectedId": {"anyOf": [ref("Id"), {"type": "null"}]}},
        "replace-intent": {"record": {"anyOf": [ref("EditIntentRecord"), {"type": "null"}]},
                           "expectedId": {"anyOf": [ref("Id"), {"type": "null"}]}},
        "drive/read-resource": {"metadata": ref("ResourceMetadata")},
        "drive/save-resource": {"metadata": ref("ResourceMetadata")},
    }
    for path, properties in fields.items():
        operation = schema["paths"]["/api/edits/" + path]["post"]
        model_ref = operation["requestBody"]["content"]["application/json"]["schema"]["$ref"]
        components[model_ref.rsplit("/", 1)[1]]["properties"].update(properties)
    for path, payload in {
        "checkpoint": ref("RepositoryCheckpoint"),
        "datasets": {"type": "array", "items": ref("DatasetManifest")},
        "dataset-control": {"anyOf": [ref("DatasetControlRecord"), {"type": "null"}]},
        "replace-dataset-control": {"type": "object", "properties": {"status": {"enum": ["written", "conflict"]}}, "required": ["status"], "additionalProperties": False},
        "store-resource": ref("ResourceMetadata"),
        "resource-metadata": {"anyOf": [ref("ResourceMetadata"), {"type": "null"}]},
        "read-resource": {"anyOf": [{"type": "object", "properties": {"metadata": ref("ResourceMetadata"), "dataBase64": {"type": "string"}},
                                     "required": ["metadata", "dataBase64"], "additionalProperties": False}, {"type": "null"}]},
        "pending": {"type": "array", "items": ref("EditBatch")},
        "pending-publications": {"type": "array", "items": ref("ContentPublication")},
        "pending-records": {"type": "array", "items": ref("EditRecord")},
        "intent": {"anyOf": [ref("EditIntentRecord"), {"type": "null"}]},
        "pending-intents": {"type": "array", "items": {"type": "object", "properties": {"targetId": ref("Id"), "record": ref("EditIntentRecord")},
                             "required": ["targetId", "record"], "additionalProperties": False}},
        "replace-intent": {"type": "object", "properties": {"status": {"enum": ["written", "cleared", "conflict"]}}, "required": ["status"], "additionalProperties": False},
    }.items():
        schema["paths"]["/api/edits/" + path]["post"]["responses"]["200"]["content"]["application/json"]["schema"] = payload
