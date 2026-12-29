// One namespace for the bundled drivers, another for operator-installed releases.
// A valid identifier grants no execution rights. Admission still binds the release.
export const HARNESS_LABELS = {
  hermes:'Hermes', openclaw:'OpenClaw', opencode:'OpenCode', octop:'Octop',
} as const;
export type PluginId = `plugin-${string}`;
export type HarnessId = keyof typeof HARNESS_LABELS | PluginId;

export function isPluginHarness(id: unknown): id is PluginId {
  return typeof id === 'string' && id.length <= 48 && /^plugin-[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(id);
}
export function isHarness(id: unknown): id is HarnessId {
  return typeof id === 'string' && (Object.hasOwn(HARNESS_LABELS,id) || isPluginHarness(id));
}
export function harnessLabel(id: HarnessId): string {
  return isPluginHarness(id) ? '插件 · '+id.slice(7) : HARNESS_LABELS[id];
}
