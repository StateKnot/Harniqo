import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';
import { HermesConnectorError } from '../../control-plane/workbench-connector/protocol.ts';
import type { NativeEventPage } from '../../control-plane/workbench-connector/event-protocol.ts';
import { workspaceModelCredential } from './workspace-credential.ts';

export type OutputSecrets = (assignment: AssignmentIdentity) => readonly string[];

export function outputGuard(native: string, model: Buffer | string, basic: boolean) {
  if (!native || !model.length) throw new HermesConnectorError('invalid_configuration');
  const fixed = basic ? [native, Buffer.from('opencode:' + native).toString('base64')] : [native];
  if (typeof model==='string') fixed.push(model);
  const secrets:OutputSecrets=a=>typeof model==='string' ? fixed : [...fixed,workspaceModelCredential(model,a)];
  return {secrets,sensitive:(text:string)=>containsSecret(text,fixed)};
}

export class CredentialOutput extends HermesConnectorError {
  constructor() { super('access_denied'); }
}

// Check decoded fields, including tool identifiers, approval arguments and filenames.
export function containsSecret(value: unknown, secrets: readonly string[]): boolean {
  if (!secrets.length) return false;
  if (typeof value === 'string' || Buffer.isBuffer(value)) return secrets.some(s => value.includes(s));
  return !!value && typeof value === 'object' && Object.values(value).some(v => containsSecret(v,secrets));
}

export function overlap(secrets: readonly string[]) {
  return Math.max(1,...secrets.map(s => Buffer.byteLength(s))) - 1;
}

// Keep whole rows behind the cursor if a credential could straddle two polls.
// The next request replays those rows even after a connector restart.
export function protectPage(page: NativeEventPage, secrets: readonly string[]): NativeEventPage {
  if (!secrets.length) return page;
  const {events,state} = page;
  const text = events.map(e => e.text ?? '').join('');
  if (containsSecret(events,secrets) || containsSecret(text,secrets)) return {events:[],state:'unavailable'};
  // A clean EOF cannot be extended. A truncated stream can end inside a blocked value.
  if (state==='closed') return page;
  let end = text.length;
  for (const s of secrets) {
    for (let i=text.indexOf(s[0]!,Math.max(0,text.length-s.length+1));i>=0 && i<end;i=text.indexOf(s[0]!,i+1)) {
      if (s.startsWith(text.slice(i))) { end=i; break; }
    }
  }
  if (end===text.length) return page;
  let length=0;
  const at=events.findIndex(row => (length+=row.text?.length ?? 0)>end);
  if (!at && state==='more') return {events:[],state:'unavailable'};
  return {events:events.slice(0,at),state};
}
