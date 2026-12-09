// All labels originate in this report's code. Never log payloads or raw exceptions.
export class DailySourceFailure extends Error {
  constructor(readonly stage: string, cause: unknown) { super("DAILY_REPORT_SOURCE_FAILED", { cause }); }
}
export class AdminDailyTrace {
  private http = new Map<string,{calls:number; ms:number; errors:number}>();
  transport(family:string): typeof fetch {
    return async (url, init) => {
      const path = new URL(url instanceof Request ? url.url : String(url)).pathname.split("/").pop() ?? "";
      const key = family+"."+(/^(cash_[a-z_]+|stockage_events|stockage_forwardings)$/.test(path)?path:"other");
      const now=performance.now();
      let ok=false;
      try {const res=await fetch(url,{...init,cache:"no-store"}); ok=res.ok; return res;}
      finally {const v=this.http.get(key)??{calls:0,ms:0,errors:0}; v.calls++;v.ms+=Math.round(performance.now()-now);if(!ok)v.errors++;this.http.set(key,v);}
    };
  }
  flush(){ this.http.forEach((v,key)=>this.event(key,v)); }
  constructor(readonly id: string, private sink: (line: string) => void = console.info) {}
  event(stage: string, fields: Record<string, number | boolean | null | string>) {
    try { this.sink(JSON.stringify({ component: "admin-daily", id: this.id, stage, ...fields })); } catch { /* telemetry is not a dependency */ }
  }
  async read<T>(stage: string, fn: () => Promise<T>, count?: (data: T) => number) {
    const start = performance.now();
    try {
      const data = await fn();
      this.event(stage, { ms: Math.round(performance.now()-start), ok: true, rows: count?.(data) ?? null });
      return data;
    } catch (e) {
      const timeout = e instanceof Error && ["AbortError","TimeoutError","AdminExpenseDiagnosticTimeout"].includes(e.name);
      this.event(stage, { ms: Math.round(performance.now()-start), ok: false, timeout });
      throw e instanceof DailySourceFailure ? e : new DailySourceFailure(stage, e);
    }
  }
}
