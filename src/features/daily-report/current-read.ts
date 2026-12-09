export function currentAdminRead(latest:{current:number},ticket:number,signal?:AbortSignal){
  return !signal?.aborted && latest.current===ticket;
}
