import * as dedicated from './dedicated-provision.mjs';

export const connect=dedicated.connectOpenCode;
export const provision=dedicated.provision.bind(null,'opencode');
export const publish=dedicated.publish.bind(null,'opencode');
export const containerArgs=(plan,pairing=false)=>dedicated.containerArgs({...plan,harness:'opencode'},pairing);

if (import.meta.main) await dedicated.main('opencode');
