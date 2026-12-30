import "server-only";

import { z } from "zod";

import type { AuthorizedAgentIdentity } from "@/server/agent-authorization";
import {
  attachConfirmedExpenseDebit,
  CashExpenseDebitError
} from "@/server/cash-expense-debit";
import type { OperationPerformanceTrace } from "@/server/operation-performance";

const AGENT_EXPENSE_ACTIONS = [
  "ENREGISTRER_DEPENSE",
  "DEMANDER_CORRECTION"
] as const;

const adminExpenseFiltersSchema = z.object({
  dateDebut: z.string().date().optional(),
  dateFin: z.string().date().optional(),
  agence: z.enum(["COO", "FIH", "LSHI", "KLZ"]).optional(),
  categorie: z.string().trim().min(1).max(200).optional(),
  devise: z.enum(["USD", "FCFA", "CDF"]).optional(),
  agent: z.string().trim().max(200).optional(),
  statut: z.enum(["ACTIVE", "CORRECTION_DEMANDEE", "CORRIGEE", "ANNULEE"]).optional(),
  reference: z.string().trim().max(200).optional(),
  page: z.number().int().positive().default(1),
  pageSize: z.number().int().min(1).max(100).default(50)
}).refine(
  (filters) => !filters.dateDebut || !filters.dateFin || filters.dateDebut <= filters.dateFin,
  "Période invalide."
);

const adminExpenseSchema = z.object({
  id: z.string().uuid(),
  expenseRequestId: z.string().uuid(),
  date: z.string().date(),
  dateHeure: z.string().datetime({ offset: true }),
  agence: z.enum(["COO", "FIH", "LSHI", "KLZ"]),
  categorie: z.string(),
  montant: z.number().positive(),
  devise: z.enum(["USD", "FCFA", "CDF"]),
  description: z.string(),
  observation: z.string(),
  agent: z.string(),
  statut: z.enum(["ACTIVE", "CORRECTION_DEMANDEE", "CORRIGEE", "ANNULEE"]),
  reference: z.string(),
  dateCreation: z.string().datetime({ offset: true }),
  dateMiseAJour: z.string().datetime({ offset: true }),
  annulee: z.boolean(),
  corrigee: z.boolean()
});

const currencyTotalsSchema = z.record(z.number().nonnegative());
const groupedTotalsSchema = z.record(currencyTotalsSchema);
const adminExpenseResponseSchema = z.object({
  success: z.literal(true),
  code: z.literal("DEPENSES_ADMIN_LISTEES"),
  lectureSeule: z.literal(true),
  depenses: z.array(adminExpenseSchema),
  pagination: z.object({
    page: z.number().int().positive(),
    pageSize: z.number().int().min(1).max(100),
    total: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative()
  }),
  totaux: z.object({
    nombreDepenses: z.number().int().nonnegative(),
    parDevise: currencyTotalsSchema,
    parAgence: groupedTotalsSchema,
    parCategorie: groupedTotalsSchema
  })
});

const cashRecoverySourceSchema = z.object({
  success: z.literal(true),
  code: z.literal("DEPENSE_CAISSE_SOURCE_LUE"),
  lectureSeule: z.literal(true),
  depense: z.object({
    expenseRequestId: z.string().uuid(),
    dateHeure: z.string().datetime({ offset: true }),
    agence: z.enum(["COO", "FIH", "LSHI", "KLZ"]),
    categorie: z.string(),
    description: z.string(),
    montant: z.number().positive(),
    devise: z.enum(["USD", "FCFA", "CDF"]),
    modePaiement: z.string(),
    reference: z.string(),
    agent: z.string(),
    observation: z.string(),
    statut: z.string(),
    creationAuditCount: z.number().int().nonnegative(),
    creationActorId: z.string(),
    creationActorName: z.string()
  })
});

export type CashRecoveryExpenseSource = z.infer<typeof cashRecoverySourceSchema>["depense"];

const expenseReadDiagnosticSchema = z.object({
  complete: z.literal(true),
  agency: z.enum(["FIH", "LSHI", "KLZ"]),
  rowsRead: z.number().int().nonnegative(),
  rowsRetained: z.number().int().nonnegative(),
  columnsRead: z.number().int().nonnegative(),
  steps: z.object({
    openSpreadsheet: z.number().finite().nonnegative().nullable(),
    openSheet: z.number().finite().nonnegative().nullable(),
    getLastRow: z.number().finite().nonnegative().nullable(),
    buildRange: z.number().finite().nonnegative().nullable(),
    getValues: z.number().finite().nonnegative().nullable(),
    parseNormalize: z.number().finite().nonnegative().nullable(),
    filter: z.number().finite().nonnegative().nullable(),
    sort: z.number().finite().nonnegative().nullable(),
    totals: z.number().finite().nonnegative().nullable(),
    pagination: z.number().finite().nonnegative().nullable(),
    responseBuild: z.number().finite().nonnegative().nullable(),
    total: z.number().finite().nonnegative()
  })
}).refine(
  (value) => value.rowsRead === 0 || Object.values(value.steps).every((duration) => duration !== null),
  "Mesure exécutée manquante."
);

export type AdminExpenseFilters = z.input<typeof adminExpenseFiltersSchema>;
export type AdminExpenseListResponse = z.infer<typeof adminExpenseResponseSchema>;
export type AdminExpenseDiagnosticResponse = AdminExpenseListResponse & {
  diagnostic: z.infer<typeof expenseReadDiagnosticSchema>;
};

type AdminExpenseIdentity = Readonly<{
  userId: string;
  email: string;
  agency: "COO" | "FIH" | "LSHI" | "KLZ" | null;
}>;

type AgentExpenseAction = (typeof AGENT_EXPENSE_ACTIONS)[number];

type AgentExpenseRequest = {
  action: AgentExpenseAction;
  donnees: Record<string, unknown>;
};

const ALLOWED_REQUEST_KEYS = new Set(["action", "donnees"]);
const ALLOWED_DATA_KEYS: Record<AgentExpenseAction, ReadonlySet<string>> = {
  ENREGISTRER_DEPENSE: new Set([
    "expenseRequestId",
    "categorie",
    "description",
    "montant",
    "devise",
    "modePaiement",
    "reference",
    "observation"
  ]),
  DEMANDER_CORRECTION: new Set([
    "expenseRequestId",
    "correctionRequestId",
    "motif",
    "valeursDemandees"
  ])
};
const ALLOWED_CORRECTION_VALUE_KEYS = new Set([
  "categorie",
  "description",
  "montant",
  "devise",
  "modePaiement",
  "reference",
  "observation"
]);

export class AgentExpenseRequestError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "AgentExpenseRequestError";
  }
}

export class AdminExpenseReadError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "AdminExpenseReadError";
  }
}

export class AdminExpenseDiagnosticTimeout extends Error {
  constructor() {
    super("La lecture diagnostique a dépassé 30 secondes.");
    this.name = "AdminExpenseDiagnosticTimeout";
  }
}

export function readAdminExpenses(
  identity: AdminExpenseIdentity,
  value: AdminExpenseFilters,
  fetchImpl?: typeof fetch
): Promise<AdminExpenseListResponse>;
export function readAdminExpenses(
  identity: AdminExpenseIdentity,
  value: AdminExpenseFilters,
  fetchImpl: typeof fetch,
  diagnostic: true
): Promise<AdminExpenseDiagnosticResponse>;

export async function readAdminExpenses(
  identity: AdminExpenseIdentity,
  value: AdminExpenseFilters,
  fetchImpl: typeof fetch = fetch,
  diagnostic = false
): Promise<AdminExpenseListResponse | AdminExpenseDiagnosticResponse> {
  const filters = adminExpenseFiltersSchema.parse(value);
  if (diagnostic && !["FIH", "LSHI", "KLZ"].includes(filters.agence ?? "")) {
    throw new AdminExpenseReadError("DIAGNOSTIC_AGENCY_REQUIRED", "Agence diagnostique invalide.");
  }
  const { url, apiKey } = readExpensesAppsScriptConfiguration();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);

  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        apiKey,
        action: "LISTER_DEPENSES_ADMIN",
        acteur: {
          id: identity.userId,
          nom: identity.email,
          role: "ADMIN",
          actif: true,
          agence: identity.agency ?? ""
        },
        donnees: diagnostic ? { ...filters, diagnostic: true } : filters
      }),
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error("Le service Dépenses a refusé la lecture Admin.");
    }
    const payload: unknown = await response.json();
    if (isRecord(payload) && payload.success === false && typeof payload.code === "string") {
      throw new AdminExpenseReadError(
        payload.code,
        typeof payload.message === "string" ? payload.message : "Lecture des dépenses refusée."
      );
    }
    const parsed = adminExpenseResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new Error("Réponse Admin Dépenses invalide.");
    }
    if (!diagnostic) return parsed.data;
    const parsedDiagnostic = expenseReadDiagnosticSchema.safeParse(
      isRecord(payload) ? payload.diagnostic : undefined
    );
    if (!parsedDiagnostic.success || parsedDiagnostic.data.agency !== filters.agence) {
      throw new AdminExpenseReadError("DIAGNOSTIC_INCOMPLETE", "Mesures diagnostiques absentes ou incomplètes.");
    }
    return { ...parsed.data, diagnostic: parsedDiagnostic.data };
  } catch (error) {
    if (diagnostic && controller.signal.aborted) {
      throw new AdminExpenseDiagnosticTimeout();
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/** Lecture ciblée : aucune action d'enregistrement n'est envoyée à Apps Script. */
export async function readCashRecoveryExpenseSource(
  identity: AdminExpenseIdentity,
  expenseRequestId: string,
  fetchImpl: typeof fetch = fetch
): Promise<CashRecoveryExpenseSource> {
  const id = z.string().uuid().parse(expenseRequestId).toLowerCase();
  const { url, apiKey } = readExpensesAppsScriptConfiguration();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        apiKey,
        action: "LIRE_DEPENSE_CAISSE_ADMIN",
        acteur: {
          id: identity.userId,
          nom: identity.email,
          role: "ADMIN",
          actif: true,
          agence: identity.agency ?? ""
        },
        donnees: { expenseRequestId: id }
      }),
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal
    });
    if (!response.ok) throw new AdminExpenseReadError("SOURCE_UNAVAILABLE", "Source Dépenses indisponible.");
    const payload: unknown = await response.json();
    const parsed = cashRecoverySourceSchema.safeParse(payload);
    if (!parsed.success || parsed.data.depense.expenseRequestId.toLowerCase() !== id) {
      throw new AdminExpenseReadError("SOURCE_UNCERTIFIED", "Dépense source non certifiable.");
    }
    return parsed.data.depense;
  } finally {
    clearTimeout(timeout);
  }
}

export async function forwardAgentExpenseRequest(
  identity: AuthorizedAgentIdentity,
  value: unknown,
  trace?: OperationPerformanceTrace
): Promise<unknown> {
  const validationStartedAt = performance.now();
  const request = validateAgentExpenseRequest(value);
  trace?.add("validation", performance.now() - validationStartedAt);
  const { url, apiKey } = readExpensesAppsScriptConfiguration();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);

  try {
    const callAppsScript = () => fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        apiKey,
        action: request.action,
        acteur: {
          id: identity.userId,
          nom: identity.nom,
          role: identity.role,
          actif: true,
          agence: identity.agence
        },
        donnees: request.donnees
      }),
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal
    });
    const response = trace
      ? await trace.measure("apps_script_ecriture", callAppsScript)
      : await callAppsScript();

    if (!response.ok) {
      throw new Error("Le service Dépenses a refusé la requête.");
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("application/json")) {
      throw new Error("Réponse invalide du service Dépenses.");
    }

    const result: unknown = await response.json();
    if (request.action === "ENREGISTRER_DEPENSE" &&
        (!isRecord(result) || result.success !== true ||
          result.expenseRequestId !== request.donnees.expenseRequestId ||
          (result.code !== "DEPENSE_ENREGISTREE" && result.code !== "DEPENSE_DEJA_ENREGISTREE"))) {
      throw new AgentExpenseRequestError("Réponse Dépenses non concordante. Vérification nécessaire.", 409);
    }
    try {
      return trace
        ? await trace.measure("caisse", () => attachConfirmedExpenseDebit(identity, request, result))
        : await attachConfirmedExpenseDebit(identity, request, result);
    } catch (error) {
      if (error instanceof CashExpenseDebitError) {
        if (isRecord(result) && result.code === "DEPENSE_DEJA_ENREGISTREE") {
          throw new AgentExpenseRequestError(
            "Dépense déjà enregistrée. Débit Caisse non confirmé : ne recréez pas la dépense, contactez l’Admin.",
            error.status
          );
        }
        throw new AgentExpenseRequestError(
          error.code === "IDEMPOTENCY_CONFLICT"
            ? "Identifiant de dépense déjà utilisé avec un contenu différent."
            : "Le service Caisse est temporairement indisponible.",
          error.status
        );
      }
      throw error;
    }
  } finally {
    clearTimeout(timeout);
  }
}

function validateAgentExpenseRequest(value: unknown): AgentExpenseRequest {
  if (!isRecord(value) || hasUnexpectedKeys(value, ALLOWED_REQUEST_KEYS)) {
    throw new AgentExpenseRequestError("Requête Dépenses invalide.");
  }

  const action = value.action;
  if (
    typeof action !== "string" ||
    !AGENT_EXPENSE_ACTIONS.includes(action as AgentExpenseAction)
  ) {
    throw new AgentExpenseRequestError("Action Dépenses non autorisée.");
  }

  const typedAction = action as AgentExpenseAction;
  const donnees = value.donnees;
  if (
    !isRecord(donnees) ||
    hasUnexpectedKeys(donnees, ALLOWED_DATA_KEYS[typedAction])
  ) {
    throw new AgentExpenseRequestError("Données Dépenses invalides.");
  }

  if (typedAction === "DEMANDER_CORRECTION") {
    const valeursDemandees = donnees.valeursDemandees;
    if (
      !isRecord(valeursDemandees) ||
      hasUnexpectedKeys(valeursDemandees, ALLOWED_CORRECTION_VALUE_KEYS)
    ) {
      throw new AgentExpenseRequestError(
        "Valeurs de correction invalides."
      );
    }
  }

  return { action: typedAction, donnees };
}

function readExpensesAppsScriptConfiguration() {
  const url = process.env.DEPENSES_PUBLIC_APPS_SCRIPT_URL?.trim();
  const apiKey = process.env.DEPENSES_PUBLIC_API_KEY;

  if (!url || !apiKey) {
    throw new Error("Configuration serveur Dépenses manquante.");
  }

  const parsedUrl = new URL(url);
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.hostname !== "script.google.com" ||
    !parsedUrl.pathname.endsWith("/exec")
  ) {
    throw new Error("URL serveur Dépenses invalide.");
  }

  return { url: parsedUrl.toString(), apiKey };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function hasUnexpectedKeys(
  value: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>
) {
  return Object.keys(value).some((key) => !allowedKeys.has(key));
}
