import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { ListedDeployment } from '../src/shared/interface';
import { projectDirectory, projectLabels } from '../src/shared/workbench-projects';

const org = randomUUID(), first = randomUUID(), second = randomUUID();
const target = (projectId: string, organizationId: string = org): ListedDeployment => ({
  id: randomUUID(), projectId, organizationId, name: 'Hermes', sessionId: randomUUID(), harness: 'hermes',
});
const page = { principal_id: randomUUID(), authority: 'member' as const, organization_id: org, name: 'Design',
  section: 'projects' as const, project_id: null, revision: 1, next: null, items: [{ id: first, name: 'QA', roles: [], manage: false }] };

test('identical labels and repeated project IDs across organizations never merge targets', () => {
  const a = target(first), b = target(second), c = target(first, randomUUID()), d = target(first);
  const directory = projectDirectory([a, b, c, d]);
  assert.equal(directory.size, 3);
  assert.deepEqual(directory.get(org + '/' + first), [a, d]);
  assert.deepEqual(directory.get(org + '/' + second), [b]);
  assert.equal(projectDirectory([b]).get(org + '/' + first), undefined);
});

test('label pagination only enriches visible deployments and stops on a scope or membership change', async () => {
  const targets = [target(first), target(second)];
  for (const change of [{}, {organization_id:randomUUID()}, {principal_id:randomUUID()}, {revision:2}]) {
    const result = await projectLabels(targets, () => true, async query => {
      assert.equal(query.section, 'navigation');
      if (!query.after) return {ok:true, page:{...page, next:first}};
      assert.equal(query.after, first);
      return {ok:true, page:{...page, ...change, items:[{...page.items[0]!,id:second}, {...page.items[0]!,id:randomUUID()}]}};
    });
    if (Object.keys(change).length) assert.equal(result, undefined);
    else assert.deepEqual([...result!.names], [[first,'QA'],[second,'QA']]);
  }
  assert.equal(await projectLabels(targets, () => false, async () => assert.fail('stale request')), undefined);
  assert.equal(await projectLabels(targets, () => true, async () => ({ok:false,error:'access_denied'})), undefined);
});
