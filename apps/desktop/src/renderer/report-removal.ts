import {useEffect,useState} from 'react';
import type {DispositionImpact} from '@harniqo/client/runtime';

type Report=NonNullable<DispositionImpact['report_selection']>[number];
const removals=new EventTarget();

// A task can be open alongside a comparison or a historical reference.
// Forget only matching projections. Server checks still guard every export.
export function forgetReports(selection:Report[]) {
  for(const {kind,id} of selection) removals.dispatchEvent(new Event(kind+'/'+id));
}

export function useReportRemoved(kind:Report['kind'],id:string|undefined) {
  const [removed,setRemoved]=useState<string>();
  useEffect(()=>{
    if(!id) return;
    const key=kind+'/'+id;
    const clear=()=>setRemoved(id);
    removals.addEventListener(key,clear);
    return ()=>removals.removeEventListener(key,clear);
  },[kind,id]);
  return !!id&&removed===id;
}
