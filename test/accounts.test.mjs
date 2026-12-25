// Tests for several GitHub accounts: endpoints pinned to one account (/<account>/mcp) and switching on /mcp. GitHub and Access are replaced with a fetch mock (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.ts";

const TEAM = "https://team.cloudflareaccess.example";
const AUD = "aud-github-mcp";
const base = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, GITHUB_TOKEN: "ghp_default", DEFAULT_OWNER: "octo-user", GITHUB_API: "https://api.github.com" };
const multi = { ...base, ACCOUNTS: { "work": { default_owner: "octo-org" }, "no-token": {} }, GITHUB_TOKEN_WORK: "ghp_work" };

const keyPair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const JWKS = { keys: [{ ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)), kid: "k1", alg: "RS256" }] };
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const signed = `${b64url(JSON.stringify({ alg: "RS256", kid: "k1" }))}.${b64url(JSON.stringify({ aud: [AUD], iss: TEAM, exp: now + 600, iat: now }))}`;
const JWT = `${signed}.${b64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keyPair.privateKey, new TextEncoder().encode(signed)))}`;

let calls = [];
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.pathname === "/cdn-cgi/access/certs") return new Response(JSON.stringify(JWKS), { headers: { "content-type": "application/json" } });
  calls.push({ path: url.pathname, authorization: init.headers?.authorization });
  return new Response(JSON.stringify({ full_name: url.pathname.replace("/repos/", ""), default_branch: "main" }), { headers: { "content-type": "application/json" } });
};

const at = (path, method, params, env = multi, jwt = JWT) =>
  worker.fetch(new Request(`https://mcp-github.example${path}`, { method: "POST", headers: { "content-type": "application/json", ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), env);
const repoGet = (path, repo, env) => at(path, "tools/call", { name: "gh_repo_get", arguments: { repo } }, env).then((r) => r.json());

test("/<account>/mcp uses that account's token and default owner; /mcp keeps the default ones", async () => {
  calls = [];
  const r = await repoGet("/work/mcp", "app");
  assert.notEqual(r.result.isError, true);
  assert.deepEqual(calls, [{ path: "/repos/octo-org/app", authorization: "Bearer ghp_work" }]);
  calls = [];
  await repoGet("/mcp", "site");
  assert.deepEqual(calls, [{ path: "/repos/octo-user/site", authorization: "Bearer ghp_default" }]);
  const init = await at("/work/mcp/", "initialize", {}).then((x) => x.json());
  assert.equal(init.result.serverInfo.name, "github-mcp (work)");
  assert.match(init.result.instructions, /GitHub account 'work'/);
  assert.match(init.result.instructions, /Default owner is 'octo-org'/);
  const def = await at("/mcp", "initialize", {}).then((x) => x.json());
  assert.equal(def.result.serverInfo.name, "github-mcp");
});

test("an account without its secret is unconfigured (gh_status only) and never borrows GITHUB_TOKEN", async () => {
  calls = [];
  const list = await at("/no-token/mcp", "tools/list", {}).then((x) => x.json());
  assert.deepEqual(list.result.tools.map((t) => t.name), ["gh_status"]);
  const denied = await repoGet("/no-token/mcp", "site");
  assert.equal(denied.error.code, -32602);
  assert.equal(calls.length, 0);
  const init = await at("/no-token/mcp", "initialize", {}).then((x) => x.json());
  assert.equal(init.result.serverInfo.name, "github-mcp (no-token) (unconfigured)");
  assert.match(init.result.instructions, /GITHUB_TOKEN_NO_TOKEN/);
});

test("unknown accounts and odd keys are 404, Access still guards account endpoints, ACCOUNTS may be a JSON string", async () => {
  for (const p of ["/nope/mcp", "/WORK/mcp", "/__proto__/mcp", "/constructor/mcp", "/work/x/mcp", "/work"]) assert.equal((await at(p, "ping")).status, 404, p);
  assert.equal((await at("/work/mcp", "ping", undefined, base)).status, 404);
  assert.equal((await at("/work/mcp", "ping", undefined, multi, null)).status, 403);
  assert.equal((await at("/work/mcp", "ping", undefined, { ...multi, ACCOUNTS: JSON.stringify(multi.ACCOUNTS) })).status, 200);
  assert.equal((await at("/work/mcp", "ping", undefined, { ...multi, ACCOUNTS: "{broken" })).status, 404);
});

// ---------- switching accounts on /mcp ----------
const many = { ...multi, ACCOUNTS: { "work": { default_owner: "octo-org", owners: ["Octo-Labs"] }, "no-token": { owners: ["ghost"] } } };
const call = (name, args, env = many, path = "/mcp") => at(path, "tools/call", { name, arguments: args }, env).then((r) => r.json());
const tools = (path, env) => at(path, "tools/list", {}, env).then((x) => x.json()).then((x) => x.result.tools);

test("/mcp picks the account from the target owner, and account overrides it", async () => {
  const cases = [
    ["gh_repo_get", { repo: "site" }, "/repos/octo-user/site", "ghp_default", "octo-user"],
    ["gh_repo_get", { repo: "octo-org/app" }, "/repos/octo-org/app", "ghp_work", "work"],
    ["gh_repo_get", { repo: "Octo-Labs/app" }, "/repos/Octo-Labs/app", "ghp_work", "work"],
    ["gh_repo_get", { owner: "octo-labs", repo: "app" }, "/repos/octo-labs/app", "ghp_work", "work"],
    ["gh_repo_get", { repo: "someone/else" }, "/repos/someone/else", "ghp_default", "octo-user"],
    ["gh_repo_get", { repo: "someone/else", account: "work" }, "/repos/someone/else", "ghp_work", "work"],
    ["gh_repo_get", { repo: "app", account: "work" }, "/repos/octo-org/app", "ghp_work", "work"],
    ["gh_repo_get", { repo: "octo-org/app", account: "octo-user" }, "/repos/octo-org/app", "ghp_default", "octo-user"],
    ["gh_api", { path: "/repos/octo-labs/app/topics" }, "/repos/octo-labs/app/topics", "ghp_work", "work"],
    ["gh_api", { path: "https://api.github.com/orgs/octo-labs" }, "/orgs/octo-labs", "ghp_work", "work"],
    ["gh_api", { path: "/user" }, "/user", "ghp_default", "octo-user"],
    ["gh_search", { type: "code", q: "foo repo:octo-labs/app" }, "/search/code", "ghp_work", "work"],
  ];
  for (const [name, args, path, token, account] of cases) {
    calls = [];
    const r = await call(name, args);
    assert.notEqual(r.result.isError, true, JSON.stringify(args));
    assert.deepEqual(calls, [{ path, authorization: `Bearer ${token}` }], JSON.stringify(args));
    assert.equal(r.result._meta["github-mcp/account"], account);
  }
});

test("/mcp refuses an unknown account and never falls back to another account's token", async () => {
  calls = [];
  const unknown = await call("gh_repo_get", { repo: "site", account: "nope" });
  assert.equal(unknown.result.isError, true);
  assert.match(unknown.result.content[0].text, /available: octo-user, work, no-token/);
  for (const [name, args] of [["gh_repo_get", { repo: "ghost/x" }], ["gh_status", { account: "no-token" }]]) {
    const r = await call(name, args);
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /secret put GITHUB_TOKEN_NO_TOKEN/);
  }
  assert.equal(calls.length, 0);
});

test("gh_accounts and the account argument exist only on /mcp with more than one account", async () => {
  const all = await tools("/mcp", many);
  assert.equal(all[0].name, "gh_accounts");
  for (const t of all.slice(1)) assert.deepEqual(t.inputSchema.properties.account?.enum, ["octo-user", "work", "no-token"], t.name);
  for (const [path, env] of [["/mcp", base], ["/work/mcp", many], ["/mcp", { ...many, ACCOUNTS: "{broken" }]]) {
    assert.ok(!(await tools(path, env)).some((t) => t.name === "gh_accounts" || t.inputSchema.properties.account), path);
  }
  const list = JSON.parse((await call("gh_accounts", {})).result.content[0].text).accounts;
  assert.deepEqual(list.map((a) => [a.account, a.default, a.configured]), [["octo-user", true, true], ["work", false, true], ["no-token", false, false]]);
  assert.ok(!JSON.stringify(list).includes("ghp_"));
  const init = await at("/mcp", "initialize", {}, many).then((x) => x.json());
  assert.match(init.result.instructions, /'work' \(owners: octo-org, octo-labs\)/);
});

test("without any token /mcp still lists its accounts and gh_status; DEFAULT_ACCOUNT names the default account", async () => {
  const none = { ...many, GITHUB_TOKEN: undefined, GITHUB_TOKEN_WORK: undefined };
  assert.deepEqual((await tools("/mcp", none)).map((t) => t.name), ["gh_accounts", "gh_status"]);
  assert.equal(JSON.parse((await call("gh_accounts", {}, none)).result.content[0].text).accounts[1].missing_secret, "GITHUB_TOKEN_WORK");
  calls = [];
  const named = await call("gh_repo_get", { repo: "octo-org/app", account: "personal" }, { ...many, DEFAULT_ACCOUNT: "Personal" });
  assert.equal(named.result._meta["github-mcp/account"], "personal");
  assert.equal(calls[0].authorization, "Bearer ghp_default");
});
