import * as dedicated from './dedicated-provision.mjs';

export const provision=dedicated.provision.bind(null,'octop');
export const publish=dedicated.publish.bind(null,'octop');
export const containerArgs=plan=>dedicated.containerArgs({...plan,harness:'octop'},false);
if (import.meta.main) await dedicated.main('octop');
