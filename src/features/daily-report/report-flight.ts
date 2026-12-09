export function beginReportFlight(slot:{current:AbortController|null}){
  slot.current?.abort();
  const controller=new AbortController();
  slot.current=controller;
  return { signal:controller.signal, current:()=>!controller.signal.aborted && slot.current===controller };
}
