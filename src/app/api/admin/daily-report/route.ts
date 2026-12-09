import { authorizeAdminRequest } from "@/server/admin-authorization";
import { allReportAgencies, readDailyReport } from "@/server/daily-report-source";
import { parseAdminReportPeriod } from "@/server/daily-report-request";
import { AdminDailyTrace, DailySourceFailure } from "@/server/admin-daily-trace";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const trace = new AdminDailyTrace(crypto.randomUUID());
  const start = performance.now();
  try {
    const auth = await trace.read("authorization", () => authorizeAdminRequest(request));
    if (!auth.authorized) return Response.json({ message: "Accès refusé." }, { status: auth.status });
    const period = parseAdminReportPeriod(request);
    const data = await readDailyReport({ from: period.from, to: period.to, agencies: allReportAgencies(), actor: { userId: auth.userId, email: auth.email, agency: auth.agency }, includePrivateNotes: true }, trace);
    return await trace.read("serialization",async()=>Response.json(data,{headers:{"Cache-Control":"private, no-store","X-Report-Id":trace.id}}));
  } catch (error) {
    const invalidPeriod = error instanceof Error && error.message.includes("REPORT_PERIOD");
    const source = error instanceof DailySourceFailure;
    return Response.json({ message: invalidPeriod ? "Période invalide." : "Rapport journalier indisponible.", code: source ? "REPORT_SOURCE_UNAVAILABLE" : undefined }, {status:invalidPeriod?400:503,headers:{"Cache-Control":"private, no-store","X-Report-Id":trace.id,...(source?{"X-Report-Source-Failure":"1"}:{})}});
  } finally { trace.flush(); trace.event("total",{ms:Math.round(performance.now()-start)}); }
}
