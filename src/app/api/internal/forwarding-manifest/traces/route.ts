import { timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";

import { readForwardingManifestProjectionTraces, readForwardingPaymentIdentities, readNativeProjectionProofs } from "@/server/forwarding-manifest-projection";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  if (!authorized(request.headers.get("authorization"))) {
    return response({ success: false, code: "ACCESS_DENIED" }, 401);
  }
  try {
    const params = new URL(request.url).searchParams;
    if (params.get("view") === "native-coo-handover") {
      const agency = params.get("agency"), code = params.get("code");
      if (!(agency === "FIH" || agency === "LSHI" || agency === "KLZ") ||
          !code || !/^[A-Z0-9][A-Z0-9._/-]{1,63}$/.test(code)) return response({success:false,code:"INVALID_IDENTITY"},400);
      const {readNativeCooCertificate} = await import("@/server/native-coo-manifest-certificate");
      return response({success:true, certificate:await readNativeCooCertificate(agency,code)},200);
    }
    const [forwardingPaymentIdentities, traces] = await Promise.all([
      readForwardingPaymentIdentities(), readForwardingManifestProjectionTraces()
    ]);
    const guard = request.headers.get("x-projection-proof") === "2" ? await readNativeProjectionProofs() : undefined;
    return response({ success: true, identityIndexComplete: true, forwardingPaymentIdentities, traces, guard }, 200);
  } catch {
    return response({ success: false, code: "FORWARDING_TRACE_SOURCE_UNAVAILABLE" }, 503);
  }
}

function authorized(header: string | null) {
  const expected = process.env.FORWARDING_MANIFEST_SYNC_TOKEN?.trim();
  const supplied = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!expected || !supplied) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length && timingSafeEqual(left, right);
}

function response(body: unknown, status: number) {
  const result = NextResponse.json(body, { status });
  result.headers.set("Cache-Control", "private, no-store, max-age=0");
  result.headers.set("Pragma", "no-cache");
  return result;
}
