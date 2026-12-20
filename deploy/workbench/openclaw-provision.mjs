import * as dedicated from './dedicated-provision.mjs';

export const provision=dedicated.provision.bind(null,'openclaw');
export const publish=dedicated.publish.bind(null,'openclaw');
export const containerArgs=(plan,pairing=false)=>dedicated.containerArgs({...plan,harness:'openclaw'},pairing);

if (import.meta.main) await dedicated.main('openclaw');
