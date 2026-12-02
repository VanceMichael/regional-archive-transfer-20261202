import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('拆分备注可从原版库存查到逻辑项和刊物身份', () => {
  const root = new URL('../examples/', import.meta.url);
  const crosswalk = readFileSync(new URL('holdings-crosswalk.ndjson', root), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const destinations = new Set();
  for (const item of crosswalk) {
    const inventory = JSON.parse(readFileSync(new URL(`objects/${item.oldId}/inventory.json`, root), 'utf8'));
    assert(Object.values<string[]>(inventory.versions[item.revision].state).flat().includes(item.oldLogical));
    assert(item.childId.startsWith(item.oldId + '/'));
    destinations.add(item.childOwner);
  }
  assert.equal(destinations.size, 2);
});
