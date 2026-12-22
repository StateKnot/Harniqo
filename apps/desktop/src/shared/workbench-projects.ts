import type { ListedDeployment, ProjectLabelQuery, WorkspaceResult } from './interface';
import type { TeamPage } from '@harniqo/client/runtime';

export function projectDirectory(targets: ListedDeployment[]) {
  const groups = new Map<string, ListedDeployment[]>();
  for (const target of targets) {
    const key = target.organizationId + '/' + target.projectId;
    const group = groups.get(key);
    if (group) group.push(target);
    else groups.set(key, [target]);
  }
  return groups;
}

// Names are optional display metadata. Only the live deployment directory supplies targets.
export async function projectLabels(targets: Pick<ListedDeployment, "organizationId" | "projectId">[], current: () => boolean,
  read: (query: ProjectLabelQuery) => Promise<WorkspaceResult<{page: TeamPage}>>) {
  const organization = targets[0]?.organizationId;
  const pending = new Set(targets.map(target => target.projectId));
  const names = new Map<string, string>();
  let after: string | undefined;
  let first: TeamPage | undefined;
  // Bound optional enrichment even for accounts with thousands of unrelated projects.
  for (let index = 0; index < 5 && current() && pending.size; index++) {
    const result = await read({ section: 'navigation', ...(after && { after }) });
    if (!result.ok) break;
    const { page } = result;
    if (page.section !== 'projects' || page.organization_id !== organization ||
      (first && (first.revision !== page.revision || first.principal_id !== page.principal_id))) return;
    first ??= page;
    for (const item of page.items) if (pending.delete(item.id)) names.set(item.id, item.name);
    if (!page.next) break;
    after = page.next;
  }
  return first && { organization: first.name, names };
}
