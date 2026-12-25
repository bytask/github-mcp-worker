/**
 * Several GitHub accounts behind one Worker.
 *
 *   /mcp            → one connector for all accounts. Each call picks its account: the `account` argument if given, otherwise the
 *                     account whose `owners` include the target owner (repo owner, gh_api path, gh_search repo:/org:/user:), otherwise the default
 *   /<account>/mcp  → a connector pinned to one account listed in ACCOUNTS
 *
 * There is no "current account" state, so parallel conversations cannot affect each other.
 * An account never borrows another account's token.
 */
import type { Env as BaseEnv } from "./github.ts";

export interface AccountConfig {
  /** Owner used when a tool call omits it */
  default_owner?: string;
  /** Repository owners this account is chosen for (e.g. its organizations). default_owner is always included */
  owners?: string[];
}

/**
 * ACCOUNTS: GitHub accounts besides the default one (a JSON object var; a JSON string is accepted too).
 * DEFAULT_ACCOUNT: name of the default account (falls back to DEFAULT_OWNER, then "default").
 */
export type Env = BaseEnv & { ACCOUNTS?: Record<string, AccountConfig> | string; DEFAULT_ACCOUNT?: string };

export interface Account {
  key: string;
  isDefault: boolean;
  owners: string[]; // lowercase
  secret: string;
  env: Env;
}

const ACCOUNT_KEY = /^[a-z0-9][a-z0-9-]{0,30}$/;

export function accountSecretName(account: string): string {
  return `GITHUB_TOKEN_${account.toUpperCase().replace(/-/g, "_")}`;
}

function parseAccounts(env: Env): Record<string, AccountConfig> {
  try {
    const v = typeof env.ACCOUNTS === "string" ? JSON.parse(env.ACCOUNTS) : env.ACCOUNTS;
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** The env with the token and default owner swapped for the account's */
function accountEnv(env: Env, key: string, config: AccountConfig | undefined): Env {
  const token = (env as unknown as Record<string, unknown>)[accountSecretName(key)];
  return { ...env, GITHUB_TOKEN: typeof token === "string" && token ? token : undefined, DEFAULT_OWNER: config?.default_owner ?? "" };
}

/** Returns the account a path is pinned to (null for /mcp) and the env to serve it with, or null if the path is not an MCP endpoint */
export function resolveAccount(pathname: string, env: Env): { account: string | null; env: Env } | null {
  const path = pathname.replace(/\/$/, "");
  if (path === "/mcp") return { account: null, env };
  const key = path.match(/^\/([^/]+)\/mcp$/)?.[1];
  if (!key || !ACCOUNT_KEY.test(key)) return null;
  const accounts = parseAccounts(env);
  return Object.hasOwn(accounts, key) ? { account: key, env: accountEnv(env, key, accounts[key]) } : null;
}

/** Accounts /mcp can switch between. The default comes first; without ACCOUNTS it is the only one */
export function listAccounts(env: Env): Account[] {
  const lower = (xs: unknown[]) => [...new Set(xs.filter((x): x is string => typeof x === "string" && x !== "").map((x) => x.toLowerCase()))];
  const defaultKey = (env.DEFAULT_ACCOUNT || env.DEFAULT_OWNER || "default").toLowerCase();
  const out: Account[] = [{ key: defaultKey, isDefault: true, owners: lower([env.DEFAULT_OWNER]), secret: "GITHUB_TOKEN", env }];
  for (const [key, config] of Object.entries(parseAccounts(env))) {
    if (!ACCOUNT_KEY.test(key) || key === defaultKey) continue;
    const owners = lower([config?.default_owner, ...(Array.isArray(config?.owners) ? config.owners : [])]);
    out.push({ key, isDefault: false, owners, secret: accountSecretName(key), env: accountEnv(env, key, config) });
  }
  return out;
}

/** Reads the target owner from the arguments (lowercase), or null when there is none to go by */
function targetOwner(tool: string, args: Record<string, unknown>): string | null {
  const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  let owner = s("owner");
  if (!owner && s("repo").includes("/")) owner = s("repo").split("/", 1)[0];
  if (!owner && tool === "gh_api") {
    const path = s("path").replace(/^https?:\/\/[^/]+/, "").replace(/^\/+/, "");
    owner = path.match(/^(?:repos|orgs|users)\/([^/?#]+)/)?.[1] ?? "";
  }
  if (!owner && tool === "gh_search") owner = s("q").match(/(?:^|\s)(?:repo|org|user):"?([^\s/"]+)/)?.[1] ?? "";
  return owner ? owner.toLowerCase() : null;
}

/** Chooses the account for a call. An unknown name is an error rather than a silent fallback to the default */
export function pickAccount(accounts: Account[], tool: string, args: Record<string, unknown>): Account | { error: string } {
  const asked = args.account;
  if (asked !== undefined && asked !== null && asked !== "") {
    const hit = accounts.find((a) => a.key === String(asked).trim().toLowerCase());
    return hit ?? { error: `Unknown account: ${String(asked)} (available: ${accounts.map((a) => a.key).join(", ")})` };
  }
  const owner = targetOwner(tool, args);
  return (owner && accounts.find((a) => a.owners.includes(owner))) || accounts[0];
}

/** Adds the account argument to a tool's inputSchema */
export function withAccountArg(inputSchema: Record<string, unknown>, accounts: Account[]): Record<string, unknown> {
  return {
    ...inputSchema,
    properties: {
      ...(inputSchema.properties as Record<string, unknown>),
      account: { type: "string", enum: accounts.map((a) => a.key), description: `GitHub account to act as. Omit to choose by repository owner, else '${accounts[0].key}'.` },
    },
  };
}

export const ACCOUNTS_TOOL = {
  name: "gh_accounts",
  description: "List the GitHub accounts this server can act as, which one is the default, and which repository owners each one is chosen for. Pass a name as 'account' to any gh_* tool to switch.",
  inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
};

export function describeAccounts(accounts: Account[]) {
  return accounts.map((a) => ({
    account: a.key,
    default: a.isDefault,
    configured: Boolean(a.env.GITHUB_TOKEN),
    default_owner: a.env.DEFAULT_OWNER || null,
    owners: a.owners,
    ...(a.env.GITHUB_TOKEN ? {} : { missing_secret: a.secret }),
  }));
}
