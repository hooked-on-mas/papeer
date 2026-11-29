import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { DatasetControlRecord } from '../src/runtime/edits/contracts.ts';
import { assertDatasetControlPlan, assertDatasetControlTransition } from '../src/runtime/edits/datasetControl.ts';

const fixture = JSON.parse(readFileSync(new URL('../../tests/fixtures/shared-edits.json', import.meta.url), 'utf8'));

test('the shared native control corpus validates the same phases, active pointer and epoch history in TypeScript', async () => {
  let previous: DatasetControlRecord | undefined;
  for (const record of fixture.datasetControls.initial as DatasetControlRecord[]) {
    await assertDatasetControlPlan(record, record.identity);
    assertDatasetControlTransition(previous, record);
    previous = record;
  }
  previous = fixture.datasetControls.initial[2];
  for (const record of fixture.datasetControls.rotation as DatasetControlRecord[]) {
    await assertDatasetControlPlan(record, record.identity);
    assertDatasetControlTransition(previous, record);
    previous = record;
  }
});
