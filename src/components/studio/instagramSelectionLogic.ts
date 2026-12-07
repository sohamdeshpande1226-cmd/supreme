/**
 * Task 46 — Instagram selection decision logic (pure, unit-tested).
 *
 * Every Instagram decision this panel makes is a pure function here;
 * the component renders whatever these functions return and never
 * decides on its own — eligibility always comes from the server.
 *
 * What the existing backend can and cannot say, kept straight:
 *   - /api/instagram/discover → verdict for the DEDICATED Instagram
 *     connection (the row saved by the /api/auth/instagram flow). We
 *     use it only for its own verdict; we do NOT attempt to tie it to a
 *     specific row in the stored list because the server does not tell
 *     us which row it inspected. The verdict itself is enough.
 *   - /api/instagram/mapping  → per Facebook Page, the linked Instagram
 *     account (or its honest reason for being absent). These rows come
 *     with all the information the client needs and are authoritative.
 *   - /api/social-accounts    → the allowlisted row list
 *     (platform === "instagram") for displaying what is connected.
 *
 * The panel therefore offers selection ONLY for the dedicated
 * connection (the one entity the server directly validates as eligible),
 * and reports mapping verdicts per Page alongside. Nothing here ever
 * upgrades a "not eligible" status to eligible — the client has no
 * authority to overrule the server.
 */

export interface DedicatedVerdict {
  /** status — the verbatim /api/instagram/discover answer. */
  status:
    | "not-connected"
    | "expired"
    | "unreadable-token"
    | "token-rejected"
    | "failed"
    | "personal"
    | "eligible"
    | "missing"; // backend could not be reached / malformed response
  /** Human-readable summary; safe to render. */
  summary: string;
  /** Whether eligible to publish (never guessed — BUSINESS|CREATOR only). */
  professional: boolean;
  /** Account type string as reported (BUSINESS | CREATOR | PERSONAL | unknown). */
  accountType: string | null;
}

export interface PageVerdict {
  pageAccountId: string;
  pageName: string | null;
  /** Final status label for display, always honest. */
  label: string;
  /** Which of the two broad regimes this entry belongs to. */
  linked: boolean;
  /** Whether eligible to publish (never guessed). */
  professional: boolean;
  /** Only present when linked: the account's username. */
  username: string | null;
  /** Only present when linked and accountType reported. */
  accountType: string | null;
}

export interface MappingState {
  pages: PageVerdict[];
}

/** Verdict for the dedicated connection from the /api/instagram/discover payload. */
export function dedicatedVerdict(payload: unknown): DedicatedVerdict {
  if (!isRecord(payload) || !isRecord(payload.discovery)) {
    return {
      status: "missing",
      summary: "Instagram connection could not be verified. Try again in a moment.",
      professional: false,
      accountType: null,
    };
  }

  const discovery = payload.discovery as Record<string, unknown>;
  const status = discovery.status;

  if (status === "eligible") {
    const accountType = strOf(discovery.accountType);
    const professional =
      isProfessionalAccountType(accountType) === true;
    return {
      status: "eligible",
      summary: professional
        ? `Connected${accountType ? ` - ${accountType.toUpperCase()} account` : ""}. Ready to publish to Instagram when publishing ships.`
        : "The stored connection reported eligible, but its account type could not be confirmed - reconnect to refresh it.",
      professional,
      accountType,
    };
  }

  if (status === "personal") {
    return {
      status: "personal",
      summary:
        "Connected, but a PERSONAL account cannot publish to Instagram - a Business or Creator account is required.",
      professional: false,
      accountType: "PERSONAL",
    };
  }

  if (status === "expired") {
    return {
      status: "expired",
      summary:
        "The stored connection has expired. Reconnect to refresh it before publishing.",
      professional: false,
      accountType: null,
    };
  }

  if (status === "unreadable-token") {
    return {
      status: "unreadable-token",
      summary:
        "The stored connection could not be read. Reconnect to restore Instagram publishing.",
      professional: false,
      accountType: null,
    };
  }

  if (status === "token-rejected") {
    return {
      status: "token-rejected",
      summary:
        "Instagram rejected the stored connection (expired or invalid). Reconnect to refresh it.",
      professional: false,
      accountType: null,
    };
  }

  if (status === "failed") {
    return {
      status: "failed",
      summary:
        "Instagram could not verify the account right now. Try again in a moment.",
      professional: false,
      accountType: null,
    };
  }

  // "not-connected" or any unknown status → honest empty state; no leniency.
  return {
    status: "not-connected",
    summary:
      "No Instagram account is connected yet. Connect one to enable Instagram publishing.",
    professional: false,
    accountType: null,
  };
}

/** Per-Page verdicts from the /api/instagram/mapping payload. */
export function mappingVerdicts(payload: unknown): MappingState {
  if (!isRecord(payload) || !isRecord(payload.mapping)) {
    return { pages: [] };
  }

  const mapping = payload.mapping as Record<string, unknown>;
  const pagesRaw = mapping.pages;

  if (!Array.isArray(pagesRaw)) return { pages: [] };

  return {
    pages: pagesRaw.filter(isRecord).map((entry) => {
      const linked = isRecord(entry.linked) ? entry.linked : null;
      const status = strOf(entry.status) ?? "unknown";
      const label = buildMappingLabel(status, linked);

      if (status === "linked" && linked !== null) {
        const type = strOf(linked.accountType);
        const professional = isProfessionalAccountType(type);
        return {
          pageAccountId: strOf(entry.pageAccountId) ?? "",
          pageName: strOf(entry.pageName),
          label,
          linked: true,
          professional,
          username: strOf(linked.username),
          accountType: type,
        };
      }

      return {
        pageAccountId: strOf(entry.pageAccountId) ?? "",
        pageName: strOf(entry.pageName),
        label,
        linked: false,
        professional: false,
        username: null,
        accountType: null,
      };
    }),
  };
}

function buildMappingLabel(
  status: string,
  linked: Record<string, unknown> | null,
): string {
  if (status === "linked") {
    const accountType = linked ? strOf(linked.accountType)?.toUpperCase() : null;
    const username = linked ? strOf(linked.username) : null;
    const name = username ? `@${username}` : "Instagram account";
    if (accountType === "BUSINESS" || accountType === "CREATOR") {
      return `${name} - ${accountType.toLowerCase()} — professional account, eligible to publish`;
    }
    if (accountType === "PERSONAL") {
      return `${name} - personal account, not eligible to publish`;
    }
    return `${name} - professional account`;
  }
  if (status === "not-linked") {
    return "No Instagram account linked to this Page.";
  }
  if (status === "unsupported-type") {
    return "A linked account exists but is not a professional (Business/Creator) account.";
  }
  if (status === "expired-token" || status === "unreadable-token") {
    return "This page's stored token has expired — reconnect Facebook.";
  }
  if (status === "token-rejected") {
    return "Instagram rejected this page's connection. Reconnect Facebook.";
  }
  if (status === "permission-denied") {
    return "Instagram could not verify this page (permissions may be missing). Check your Meta app settings.";
  }
  if (status === "malformed-response") {
    return "Instagram returned an unrecognised answer — try again later.";
  }
  return "Instagram could not verify this page right now.";
}

/* --- shared helpers ------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isProfessionalAccountType(type: string | null): boolean {
  if (type === null) return false;
  const normalized = type.trim().toUpperCase();
  return normalized === "BUSINESS" || normalized === "CREATOR";
}
