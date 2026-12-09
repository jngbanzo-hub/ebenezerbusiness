import { createSign } from "crypto";
import { readFileSync } from "fs";

import { z } from "zod";

import { parseAdminPaymentRow } from "@/features/admin/payments";
import {
  ADMIN_SITES,
  type AdminPayment,
  type AdminSite
} from "@/features/admin/types";
import type { OperationPerformanceTrace } from "@/server/operation-performance";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";

const adminSheetsEnvSchema = z.object({
  GOOGLE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  GOOGLE_SERVICE_ACCOUNT_JSON_BASE64: z.string().optional(),
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
  GOOGLE_SHEETS_CLIENT_EMAIL: z.string().email().optional(),
  GOOGLE_SHEETS_PRIVATE_KEY: z.string().min(1).optional(),
  GOOGLE_SHEETS_PAYMENTS_SPREADSHEET_ID: z.string().min(1)
});

type AdminGoogleSheetsConfig = {
  clientEmail: string;
  privateKey: string;
  spreadsheetId: string;
};

type ServiceAccountCredentials = {
  type?: string;
  client_email?: string;
  private_key?: string;
};

type GoogleTokenResponse = {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

type GoogleValueRange = {
  range?: string;
  values?: unknown[][];
};

type GoogleSheetsBatchResponse = {
  valueRanges?: GoogleValueRange[];
  error?: {
    message?: string;
  };
};

let tokenCache: { token: string; expiresAt: number } | null = null;

export type CanonicalPaymentLookup = { status: "FOUND"; payment: AdminPayment } | { status: "ABSENT" | "UNKNOWN" };

// Read-only lookup: an exhaustive request-id index, then only matching rows.
// A malformed, duplicated or concurrently moved row is NOT proof of absence.
export async function readCanonicalPaymentsByRequestIds(requestIds: readonly string[]): Promise<Map<string, CanonicalPaymentLookup>> {
  const ids = new Set(requestIds.map((id) => id.trim().toLowerCase()));
  if (!ids.size) return new Map();
  const config = getAdminGoogleSheetsConfig();
  const accessToken = await getGoogleAccessToken(config);
  async function batch(ranges: string[]) {
    const params = new URLSearchParams({ majorDimension: "ROWS", valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "SERIAL_NUMBER" });
    ranges.forEach((range) => params.append("ranges", range));
    const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(config.spreadsheetId)}/values:batchGet?${params}`, {
      headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store", signal: AbortSignal.timeout(10_000)
    });
    const payload = await response.json() as GoogleSheetsBatchResponse;
    if (!response.ok || !Array.isArray(payload.valueRanges) || payload.valueRanges.length !== ranges.length) throw new Error("CANONICAL_PAYMENT_READ_INCOMPLETE");
    return payload.valueRanges.map((value, index) => {
      const expected = ranges[index].replaceAll("'", "");
      const actual = value.range?.replaceAll("'", "") ?? "";
      if (actual.split("!")[0] !== expected.split("!")[0] || actual.split("!")[1]?.split(":")[0] !== expected.split("!")[1].split(":")[0] || (value.values !== undefined && !Array.isArray(value.values))) throw new Error("CANONICAL_PAYMENT_RANGE_INVALID");
      return value.values ?? [];
    });
  }
  const index = await batch(ADMIN_SITES.map((site) => `${site}!P2:P`));
  const matches: Array<{ requestId: string; site: AdminSite; row: number }> = [];
  index.forEach((rows, siteIndex) => rows.forEach((row, rowIndex) => {
    if (!Array.isArray(row)) throw new Error("CANONICAL_PAYMENT_INDEX_INVALID");
    const requestId = String(row[0] ?? "").trim().toLowerCase();
    if (ids.has(requestId)) matches.push({ requestId, site: ADMIN_SITES[siteIndex], row: rowIndex + 2 });
  }));
  const result = new Map<string, CanonicalPaymentLookup>(Array.from(ids, (id) => [id, { status: "ABSENT" }]));
  const counts = new Map<string, number>();
  matches.forEach(({ requestId }) => counts.set(requestId, (counts.get(requestId) ?? 0) + 1));
  for (let offset = 0; offset < matches.length; offset += 100) {
    const chunk = matches.slice(offset, offset + 100);
    const rows = await batch(chunk.map(({ site, row }) => `${site}!A${row}:P${row}`));
    chunk.forEach(({ requestId, site, row }, position) => {
      const values = rows[position];
      const payment = values.length === 1 && Array.isArray(values[0]) ? parseAdminPaymentRow(values[0], site, row) : null;
      result.set(requestId, counts.get(requestId) === 1 && payment?.paymentRequestId === requestId ? { status: "FOUND", payment } : { status: "UNKNOWN" });
    });
  }
  return result;
}

export async function readAdminPayments(trace?: OperationPerformanceTrace, requireCompleteSites = false, report?: import("./admin-daily-trace").AdminDailyTrace): Promise<AdminPayment[]> {
  const config = getAdminGoogleSheetsConfig();
  const valueRanges = trace
    ? await trace.measure("google_sheets", () => readPaymentSheetRanges(config))
    : await readPaymentSheetRanges(config, report);
  const parseStart = performance.now();
  const payments: AdminPayment[] = [];

  if (requireCompleteSites && !completePaymentSites(valueRanges)) throw new Error("BILAN_PAYMENT_SITES_INCOMPLETE");

  for (const site of ADMIN_SITES) {
    const valueRange = valueRanges.find(
      (candidate) => getSiteFromRange(candidate.range) === site
    );
    const rows = valueRange?.values ?? [];

    rows.forEach((row, index) => {
      const payment = parseAdminPaymentRow(row, site, index + 2);
      if (payment) {
        payments.push(payment);
      }
    });
  }

  report?.event("P1.parse",{ms:Math.round(performance.now()-parseStart),ranges:valueRanges.length,rows:valueRanges.reduce((n,r)=>n+(r.values?.length??0),0)});
  return payments;
}

export function completePaymentSites(ranges: readonly GoogleValueRange[]) {
  return ranges.length === ADMIN_SITES.length && ADMIN_SITES.every(site =>
    ranges.filter(r => getSiteFromRange(r.range) === site && /^A2:P\d*$/.test(r.range?.split("!")[1] ?? "") &&
      (r.values === undefined || (Array.isArray(r.values) && r.values.every(Array.isArray)))).length === 1);
}

export async function readAdminPaymentWindow(
  site: AdminSite,
  startRow: number,
  limit = 300
): Promise<{ payments: AdminPayment[]; nextRow: number; scannedRows: number; limitReached: boolean }> {
  const safeStart = Math.max(2, Math.floor(startRow));
  const safeLimit = Math.min(500, Math.max(1, Math.floor(limit)));
  const config = getAdminGoogleSheetsConfig();
  const accessToken = await getGoogleAccessToken(config);
  const endRow = safeStart + safeLimit - 1;
  const spreadsheetId = encodeURIComponent(config.spreadsheetId);
  const range = encodeURIComponent(`${site}!A${safeStart}:P${endRow}`);
  const response = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`,
    { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" }
  );
  const payload = (await response.json()) as GoogleValueRange & { error?: { message?: string } };
  if (!response.ok) throw new Error(payload.error?.message ?? "Lecture Google Sheets bornée impossible.");
  const rows = payload.values ?? [];
  const payments = rows.flatMap((row, index) => {
    const payment = parseAdminPaymentRow(row, site, safeStart + index);
    return payment ? [payment] : [];
  });
  return {
    payments,
    nextRow: safeStart + rows.length,
    scannedRows: rows.length,
    limitReached: rows.length === safeLimit
  };
}

export async function readAdminPaymentNextRow(site: AdminSite): Promise<number> {
  const config = getAdminGoogleSheetsConfig();
  const accessToken = await getGoogleAccessToken(config);
  const spreadsheetId = encodeURIComponent(config.spreadsheetId);
  const range = encodeURIComponent(`${site}!P2:P`);
  const response = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?majorDimension=ROWS&valueRenderOption=UNFORMATTED_VALUE`,
    { headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store" }
  );
  const payload = (await response.json()) as GoogleValueRange & { error?: { message?: string } };
  if (!response.ok) throw new Error(payload.error?.message ?? "Amorçage Google Sheets impossible.");
  return 2 + (payload.values?.length ?? 0);
}

function getAdminGoogleSheetsConfig(): AdminGoogleSheetsConfig {
  const parsed = adminSheetsEnvSchema.safeParse({
    GOOGLE_SERVICE_ACCOUNT_JSON: emptyToUndefined(
      process.env.GOOGLE_SERVICE_ACCOUNT_JSON
    ),
    GOOGLE_SERVICE_ACCOUNT_JSON_BASE64: emptyToUndefined(
      process.env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64
    ),
    GOOGLE_APPLICATION_CREDENTIALS: emptyToUndefined(
      process.env.GOOGLE_APPLICATION_CREDENTIALS
    ),
    GOOGLE_SHEETS_CLIENT_EMAIL: emptyToUndefined(
      process.env.GOOGLE_SHEETS_CLIENT_EMAIL
    ),
    GOOGLE_SHEETS_PRIVATE_KEY: emptyToUndefined(
      process.env.GOOGLE_SHEETS_PRIVATE_KEY
    ),
    GOOGLE_SHEETS_PAYMENTS_SPREADSHEET_ID: emptyToUndefined(
      process.env.GOOGLE_SHEETS_PAYMENTS_SPREADSHEET_ID
    )
  });

  if (!parsed.success) {
    throw new Error("Configuration Google Sheets Admin incomplète.");
  }

  const credentials = getServiceAccountCredentials(parsed.data);
  if (!credentials.client_email || !credentials.private_key) {
    throw new Error("Identifiants Google Sheets Admin incomplets.");
  }

  return {
    clientEmail: credentials.client_email,
    privateKey: normalizePrivateKey(credentials.private_key),
    spreadsheetId: normalizeSpreadsheetId(
      parsed.data.GOOGLE_SHEETS_PAYMENTS_SPREADSHEET_ID
    )
  };
}

async function readPaymentSheetRanges(config: AdminGoogleSheetsConfig, report?: import("./admin-daily-trace").AdminDailyTrace) {
  const accessToken = report ? await report.read("P1.auth",()=>getGoogleAccessToken(config)) : await getGoogleAccessToken(config);
  const started=performance.now();
  const spreadsheetId = encodeURIComponent(config.spreadsheetId);
  const searchParams = new URLSearchParams({
    majorDimension: "ROWS",
    valueRenderOption: "UNFORMATTED_VALUE",
    dateTimeRenderOption: "SERIAL_NUMBER"
  });

  for (const site of ADMIN_SITES) {
    searchParams.append("ranges", `${site}!A2:P`);
  }

  const response = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values:batchGet?${searchParams.toString()}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`
      },
      cache: "no-store"
    }
  );
  const payload = (await response.json()) as GoogleSheetsBatchResponse;
  report?.event("P1.batch",{ms:Math.round(performance.now()-started),status:response.status});

  if (!response.ok) {
    throw new Error(payload.error?.message ?? "Lecture Google Sheets Admin impossible.");
  }

  return payload.valueRanges ?? [];
}

async function getGoogleAccessToken(config: AdminGoogleSheetsConfig) {
  const now = Date.now();
  if (tokenCache && tokenCache.expiresAt > now + 60_000) {
    return tokenCache.token;
  }

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: createServiceAccountAssertion(config)
    }),
    cache: "no-store"
  });
  const payload = (await response.json()) as GoogleTokenResponse;

  if (!response.ok || !payload.access_token) {
    throw new Error(
      payload.error_description ?? payload.error ?? "Authentification Google impossible."
    );
  }

  tokenCache = {
    token: payload.access_token,
    expiresAt: now + (payload.expires_in ?? 3600) * 1000
  };

  return tokenCache.token;
}

function createServiceAccountAssertion(config: AdminGoogleSheetsConfig) {
  const nowInSeconds = Math.floor(Date.now() / 1000);
  const unsignedToken = `${toBase64Url(
    JSON.stringify({ alg: "RS256", typ: "JWT" })
  )}.${toBase64Url(
    JSON.stringify({
      iss: config.clientEmail,
      scope: GOOGLE_SHEETS_SCOPE,
      aud: GOOGLE_TOKEN_URL,
      exp: nowInSeconds + 3600,
      iat: nowInSeconds
    })
  )}`;
  const signer = createSign("RSA-SHA256");

  signer.update(unsignedToken);
  signer.end();

  return `${unsignedToken}.${toBase64Url(signer.sign(config.privateKey))}`;
}

function getServiceAccountCredentials(
  env: z.infer<typeof adminSheetsEnvSchema>
): ServiceAccountCredentials {
  if (env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    return parseServiceAccountJson(env.GOOGLE_SERVICE_ACCOUNT_JSON);
  }

  if (env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64) {
    return parseServiceAccountJson(
      Buffer.from(env.GOOGLE_SERVICE_ACCOUNT_JSON_BASE64, "base64").toString("utf8")
    );
  }

  if (env.GOOGLE_APPLICATION_CREDENTIALS) {
    return parseServiceAccountJson(
      readFileSync(env.GOOGLE_APPLICATION_CREDENTIALS, "utf8")
    );
  }

  return {
    client_email: env.GOOGLE_SHEETS_CLIENT_EMAIL,
    private_key: env.GOOGLE_SHEETS_PRIVATE_KEY
  };
}

function parseServiceAccountJson(value: string): ServiceAccountCredentials {
  const credentials = JSON.parse(value) as ServiceAccountCredentials;

  if (credentials.type && credentials.type !== "service_account") {
    throw new Error("Le fichier Google fourni n’est pas un compte de service.");
  }

  return credentials;
}

function getSiteFromRange(range: string | undefined): AdminSite | null {
  if (!range) {
    return null;
  }

  const normalized = range
    .split("!")[0]
    ?.replace(/^'|'$/g, "")
    .toUpperCase();
  return ADMIN_SITES.includes(normalized as AdminSite)
    ? (normalized as AdminSite)
    : null;
}

function emptyToUndefined(value: string | undefined) {
  return value?.trim() ? value : undefined;
}

function normalizeSpreadsheetId(value: string) {
  const trimmedValue = value.trim();
  return trimmedValue.match(/\/spreadsheets\/d\/([^/]+)/)?.[1] ?? trimmedValue;
}

function normalizePrivateKey(value: string) {
  return value.replace(/^"|"$/g, "").replace(/\\n/g, "\n");
}

function toBase64Url(value: string | Buffer) {
  return Buffer.from(value)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}
