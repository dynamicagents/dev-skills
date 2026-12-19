#!/usr/bin/env node
/**
 * Specs for the skills' scripts, run against throwaway repositories in a temporary
 * directory and never against a real workspace: `bootstrap` and `sync` move branches.
 *
 * git is isolated from the machine's own config, so a global signing key, hook or
 * `insteadOf` cannot change what these see. `protocol.file.allow` is what lets a
 * submodule be added from a local path, which git refuses by default.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { recordedCommit } from "../skills/superproject/scripts/submodule-config.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS = join(root, "skills");
const SUPERPROJECT = join(SKILLS, "superproject", "scripts");

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "protocol.file.allow",
  GIT_CONFIG_VALUE_0: "always",
  GIT_AUTHOR_NAME: "spec",
  GIT_AUTHOR_EMAIL: "spec@example.invalid",
  GIT_COMMITTER_NAME: "spec",
  GIT_COMMITTER_EMAIL: "spec@example.invalid"
};

const git = (args, cwd) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const node = (script, args, cwd) => spawnSync("node", [script, ...args], { cwd, env, encoding: "utf8" });

const scratch = () => mkdtempSync(join(tmpdir(), "dev-skills-"));

/** Every runnable script: a file under a skill's `scripts/` that starts with a shebang. */
const scripts = () =>
  readdirSync(SKILLS).flatMap((skill) => {
    const dir = join(SKILLS, skill, "scripts");
    let files = [];
    try {
      files = readdirSync(dir);
    } catch {
      return [];
    }
    return files
      .filter((f) => f.endsWith(".mjs") && readFileSync(join(dir, f), "utf8").startsWith("#!"))
      .map((f) => join(dir, f));
  });

test("every script answers --help without touching anything", () => {
  const cwd = scratch();
  try {
    const found = scripts();
    assert.ok(found.length > 0, "no scripts found");
    for (const script of found) {
      const run = node(script, ["--help"], cwd);
      assert.equal(run.status, 0, `${script} --help exited ${run.status}: ${run.stderr}`);
      assert.match(run.stdout, /^Usage: /, `${script} --help printed no usage`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a superproject script refuses a directory that is not a workspace", () => {
  const cwd = scratch();
  try {
    for (const name of ["bootstrap.mjs", "sync.mjs", "submodules.mjs", "skills.mjs"]) {
      const run = node(join(SUPERPROJECT, name), [], cwd);
      assert.equal(run.status, 1, `${name} exited ${run.status} outside a workspace`);
      assert.match(run.stderr, /not a workspace/, `${name} did not say why`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/**
 * A workspace with one submodule, `sub`, declared on `main`, whose remote is a bare
 * repository in the same scratch directory.
 */
const workspace = () => {
  const dir = scratch();
  const remote = join(dir, "sub.git");
  const seed = join(dir, "seed");
  git(["init", "--bare", "-b", "main", remote], dir);
  git(["init", "-b", "main", seed], dir);
  writeFileSync(join(seed, "README.md"), "sub\n");
  git(["add", "."], seed);
  git(["commit", "-m", "first"], seed);
  git(["push", remote, "main"], seed);

  const ws = join(dir, "ws");
  git(["init", "-b", "main", ws], dir);
  git(["submodule", "add", "-b", "main", remote, "sub"], ws);
  git(["commit", "-m", "add sub"], ws);
  return { dir, ws, sub: join(ws, "sub") };
};

/** `sub` on a pushed feature branch, clean, with one commit `main` does not have. */
const onFeature = (sub) => {
  git(["checkout", "-b", "feature"], sub);
  writeFileSync(join(sub, "feature.txt"), "feature\n");
  git(["add", "."], sub);
  git(["commit", "-m", "feature"], sub);
  git(["push", "-u", "origin", "feature"], sub);
};

test("sync moves a clean submodule off a branch its remote deleted, and keeps the branch", () => {
  const { dir, ws, sub } = workspace();
  try {
    onFeature(sub);
    git(["push", "origin", "--delete", "feature"], sub);

    const run = node(join(SUPERPROJECT, "sync.mjs"), [], ws);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /left `feature`, deleted upstream/);
    assert.equal(git(["symbolic-ref", "--short", "HEAD"], sub), "main");
    assert.ok(git(["branch", "--list", "feature"], sub).includes("feature"), "the branch was deleted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync leaves a submodule on a branch its remote still has", () => {
  const { dir, ws, sub } = workspace();
  try {
    onFeature(sub);

    const run = node(join(SUPERPROJECT, "sync.mjs"), [], ws);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /on `feature`, not `main` — left alone/);
    assert.equal(git(["symbolic-ref", "--short", "HEAD"], sub), "feature");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sync skips a submodule with no checkout rather than acting on the workspace", () => {
  const { dir, ws } = workspace();
  try {
    // Leaves `sub/` an empty directory, from which git walks up to the workspace.
    git(["submodule", "deinit", "-f", "sub"], ws);

    const run = node(join(SUPERPROJECT, "sync.mjs"), [], ws);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /not initialized/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap installs nothing in a submodule with no package.json, and finishes", () => {
  // `sub` holds only a README: a repository that is not an npm package yet.
  const { dir, ws } = workspace();
  try {
    mkdirSync(join(ws, ".agents", "skills", "demo"), { recursive: true });
    writeFileSync(join(ws, ".agents", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: d\n---\n");

    const run = node(join(SUPERPROJECT, "bootstrap.mjs"), [], ws);
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stdout, /\$ npm ci/);
    assert.match(run.stdout, /No package\.json, nothing to install: sub/);
    // The step after the installs still ran.
    assert.ok(lstatSync(join(ws, ".claude", "skills", "demo")).isSymbolicLink());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the recorded pointer is what the index holds", () => {
  const { dir, ws, sub } = workspace();
  try {
    const committed = recordedCommit(ws, "sub");
    assert.equal(committed, git(["rev-parse", "HEAD:sub"], ws));

    onFeature(sub);
    git(["add", "sub"], ws);
    assert.equal(recordedCommit(ws, "sub"), git(["rev-parse", "HEAD"], sub), "a staged pointer is the recorded one");

    git(["rm", "--cached", "-q", "sub"], ws);
    assert.equal(recordedCommit(ws, "sub"), null, "a staged deletion records nothing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("submodules --pushed asks the remote, so a deleted branch vouches for nothing", () => {
  const { dir, ws, sub } = workspace();
  try {
    // Relative, because the check refuses a url that is neither that nor HTTPS.
    git(["config", "-f", ".gitmodules", "submodule.sub.url", "../sub.git"], ws);
    onFeature(sub);
    git(["add", "sub"], ws);

    const check = join(SUPERPROJECT, "submodules.mjs");
    const pushed = node(check, ["--pushed"], ws);
    assert.equal(pushed.status, 0, pushed.stderr);

    // Deleted on the remote only, so this clone still holds a ref naming the commit.
    git(["--git-dir", join(dir, "sub.git"), "update-ref", "-d", "refs/heads/feature"], dir);
    const gone = node(check, ["--pushed"], ws);
    assert.equal(gone.status, 1);
    assert.match(gone.stderr, /is on no remote branch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skills will not link a directory with no SKILL.md", () => {
  const { dir, ws } = workspace();
  try {
    mkdirSync(join(ws, ".agents", "skills", "broken"), { recursive: true });

    const run = node(join(SUPERPROJECT, "skills.mjs"), [], ws);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /SKILL\.md` is missing/);
    assert.throws(() => lstatSync(join(ws, ".claude", "skills", "broken")), "a link to nothing was made");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skills --check passes a linked skill and fails an unlinked one", () => {
  const { dir, ws } = workspace();
  try {
    const add = (name) => {
      mkdirSync(join(ws, ".agents", "skills", name), { recursive: true });
      writeFileSync(join(ws, ".agents", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`);
    };
    add("linked");
    mkdirSync(join(ws, ".claude", "skills"), { recursive: true });
    symlinkSync(join("..", "..", ".agents", "skills", "linked"), join(ws, ".claude", "skills", "linked"));

    const check = join(SUPERPROJECT, "skills.mjs");
    assert.equal(node(check, ["--check"], ws).status, 0);

    add("unlinked");
    const failing = node(check, ["--check"], ws);
    assert.equal(failing.status, 1);
    assert.match(failing.stderr, /unlinked is not linked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pull-request scripts refuse arguments that name nothing, before calling GitHub", () => {
  const cwd = scratch();
  try {
    const dir = join(SKILLS, "pull-requests", "scripts");
    const threads = node(join(dir, "threads.mjs"), ["not a repo", "1"], cwd);
    assert.equal(threads.status, 1);
    assert.match(threads.stderr, /is not a repository/);

    const status = node(join(dir, "copilot-status.mjs"), ["agents-core", "abc"], cwd);
    assert.equal(status.status, 1);
    assert.match(status.stderr, /is not a pull request number/);

    const reply = node(join(dir, "reply-resolve.mjs"), ["PRRT_x"], cwd);
    assert.equal(reply.status, 1);
    assert.match(reply.stderr, /Pass the reply/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

/**
 * `cf verify` with `fetch` replaced, so nothing reaches Cloudflare: the stub prints the token and
 * the account the request would have carried, and exits 3.
 */
const CF = join(SKILLS, "cloudflare-inspect", "scripts", "cf.mjs");
const NO_NETWORK =
  "data:text/javascript," +
  encodeURIComponent(
    'globalThis.fetch = async (url, init) => { console.error(`sent ${init.headers.Authorization} to ${new URL(url).pathname}`); process.exit(3); };'
  );
const cfVerify = (cwd, vars) => {
  const { CLOUDFLARE_API_TOKEN: _token, CLOUDFLARE_ACCOUNT_ID: _account, ...rest } = env;
  return spawnSync("node", ["--import", NO_NETWORK, CF, "verify"], { cwd, env: { ...rest, ...vars }, encoding: "utf8" });
};

test("cf takes .cf.env over the environment, never one key from each, and the environment without one", () => {
  const cwd = scratch();
  try {
    const exported = { CLOUDFLARE_API_TOKEN: "exported-token", CLOUDFLARE_ACCOUNT_ID: "exported-account" };

    const none = cfVerify(cwd, {});
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no \.cf\.env in .*, and no CLOUDFLARE_API_TOKEN in the environment/);

    const half = cfVerify(cwd, { CLOUDFLARE_API_TOKEN: "exported-token" });
    assert.equal(half.status, 1);
    assert.match(half.stderr, /CLOUDFLARE_ACCOUNT_ID is missing from the environment/);

    const fromShell = cfVerify(cwd, exported);
    assert.equal(fromShell.status, 3, fromShell.stderr);
    assert.match(fromShell.stderr, /credentials from the environment/);
    assert.match(fromShell.stderr, /sent Bearer exported-token to \/client\/v4\/accounts\/exported-account\//);

    // wrangler's exported token must never stand in for the file, nor complete it.
    writeFileSync(join(cwd, ".cf.env"), "CLOUDFLARE_ACCOUNT_ID=file-account\n");
    const partial = cfVerify(cwd, exported);
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /CLOUDFLARE_API_TOKEN is missing from \.cf\.env/);

    writeFileSync(join(cwd, ".cf.env"), "CLOUDFLARE_API_TOKEN=file-token\nCLOUDFLARE_ACCOUNT_ID=file-account\n");
    const fromFile = cfVerify(cwd, exported);
    assert.equal(fromFile.status, 3, fromFile.stderr);
    assert.match(fromFile.stderr, /credentials from \.cf\.env/);
    assert.match(fromFile.stderr, /sent Bearer file-token to \/client\/v4\/accounts\/file-account\//);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("cf init writes an empty .cf.env only where git ignores it, and never over one", () => {
  const dir = scratch();
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(["init", "-q", "-b", "main"], repo);
    const init = (cwd) => node(CF, ["init"], cwd);
    const file = join(repo, ".cf.env");

    const unignored = init(repo);
    assert.equal(unignored.status, 1);
    assert.match(unignored.stderr, /git does not ignore \.cf\.env here/);
    assert.throws(() => lstatSync(file), "a file git would commit was written");

    writeFileSync(join(repo, ".gitignore"), ".cf.env\n");
    const written = init(repo);
    assert.equal(written.status, 0, written.stderr);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    const template = readFileSync(file, "utf8");
    assert.match(template, /^CLOUDFLARE_API_TOKEN=$/m);
    assert.match(template, /^CLOUDFLARE_ACCOUNT_ID=$/m);

    // Unfilled, it is still the file that answers: the shell's token does not stand in.
    const unfilled = cfVerify(repo, { CLOUDFLARE_API_TOKEN: "exported-token", CLOUDFLARE_ACCOUNT_ID: "exported-account" });
    assert.equal(unfilled.status, 1);
    assert.match(unfilled.stderr, /CLOUDFLARE_API_TOKEN is missing from \.cf\.env/);

    writeFileSync(file, "kept\n");
    const again = init(repo);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /\.cf\.env is already here/);
    assert.equal(readFileSync(file, "utf8"), "kept\n");

    // Outside a checkout there is nothing to commit it to.
    const loose = join(dir, "loose");
    mkdirSync(loose);
    assert.equal(spawnSync("node", [CF, "init"], { cwd: loose, env: { ...env, GIT_CEILING_DIRECTORIES: dir }, encoding: "utf8" }).status, 0);
    assert.match(readFileSync(join(loose, ".cf.env"), "utf8"), /^CLOUDFLARE_ACCOUNT_ID=$/m);

    // A git that cannot answer is not taken for being outside a checkout, which fails the same way.
    rmSync(file);
    const unanswered = [
      ["a broken config", () => writeFileSync(join(repo, ".git", "config"), "[core\n"), env],
      ["no git to run", () => {}, { ...env, PATH: "" }]
    ];
    for (const [why, breakIt, vars] of unanswered) {
      breakIt();
      const r = spawnSync(process.execPath, [CF, "init"], { cwd: repo, env: vars, encoding: "utf8" });
      assert.equal(r.status, 1, `${why}: ${r.stderr}`);
      assert.match(r.stderr, /could not tell whether git ignores \.cf\.env here, so init wrote nothing/, why);
      assert.throws(() => lstatSync(file), `${why}: the file was written`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * `cf` against a fake API: `CF_ROUTES` is `[pattern, status, body]` rows, matched in order
 * against the path after the account and the query, and a request no row matches exits 4. A
 * body of `null` makes the request throw the way undici refuses a header, quoting it, and one of
 * `"$echo"` answers with an empty page carrying the request's own body as `request`.
 */
const FAKE_API =
  "data:text/javascript," +
  encodeURIComponent(`globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    const at = u.pathname.replace(/^\\/client\\/v4\\/accounts\\/[^/]+\\//, "") + u.search;
    const row = JSON.parse(process.env.CF_ROUTES).find(([pattern]) => new RegExp(pattern).test(at));
    if (!row) { console.error("unrouted " + at); process.exit(4); }
    const [, status, body] = row;
    if (body === null) throw new TypeError('Headers.append: "' + init.headers.Authorization + '" is an invalid header value.');
    if (body === "$echo")
      return new Response(JSON.stringify({ success: true, result: { events: { events: [] } }, request: JSON.parse(init.body) }), { status });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  };`);
const cf = (args, routes, vars = {}) => {
  const { CLOUDFLARE_API_TOKEN: _token, CLOUDFLARE_ACCOUNT_ID: _account, ...rest } = env;
  const cwd = scratch();
  try {
    return spawnSync("node", ["--import", FAKE_API, CF, ...args], {
      cwd,
      env: { ...rest, CLOUDFLARE_API_TOKEN: "secret-token", CLOUDFLARE_ACCOUNT_ID: "acct", CF_ROUTES: JSON.stringify(routes), ...vars },
      encoding: "utf8"
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

test("cf never prints its token: a token fetch would refuse is refused first, and a failed request is redacted", () => {
  const split = cf(["verify"], [], { CLOUDFLARE_API_TOKEN: "secret-token\nsecond-line" });
  assert.equal(split.status, 1);
  assert.match(split.stderr, /CLOUDFLARE_API_TOKEN from the environment holds whitespace or a control character/);
  assert.doesNotMatch(split.stderr + split.stdout, /secret-token|second-line/);

  const thrown = cf(["verify"], [[".", 0, null]]);
  assert.equal(thrown.status, 1);
  assert.match(thrown.stderr, /failed: Headers\.append: "Bearer \*\*\*REDACTED\*\*\*"/);
  assert.doesNotMatch(thrown.stderr + thrown.stdout, /secret-token/);
});

test("cf ai leaves out a call whose value matched under another metadata key", () => {
  const calls = [
    { id: "a", created_at: "2026-01-01T00:00:01Z", model: "m", metadata: { agent: "turn" } },
    { id: "b", created_at: "2026-01-01T00:00:00Z", model: "m", metadata: { agent: "coding", phase: "turn" } }
  ];
  const routes = [["/logs\\?", 200, { success: true, result: calls, result_info: { total_count: 2 } }]];

  const digest = cf(["ai", "--phase", "turn"], routes);
  assert.equal(digest.status, 0, digest.stderr);
  assert.match(digest.stdout, /^1 calls/m);
  assert.match(digest.stdout, /\bb\b.*coding turn/);
  assert.doesNotMatch(digest.stdout, /\ba\b +m /);
  assert.match(digest.stdout, /left out 1 call whose value sat under another metadata key/);

  const json = cf(["ai", "--phase", "turn", "--json"], routes);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).result.map((l) => l.id), ["b"]);

  // A page of nothing but misbound rows says no more than that page holds no match.
  const unread = cf(["ai", "--agent", "turn", "--limit", "1"], [["/logs\\?", 200, { success: true, result: [calls[1]], result_info: { total_count: 9 } }]]);
  assert.equal(unread.status, 0, unread.stderr);
  assert.match(unread.stdout, /no match in the 1 calls read, and 8 were not read\. Pass --all/);
});

test("cf ai <id> puts a streamed chat reply back together, and prints a reply it cannot read as it is", () => {
  const log = "ai-gateway/gateways/[^/]+/logs/x";
  const stored = (reply) => [
    [`${log}/request$`, 200, { messages: [{ role: "user", content: "hi" }] }],
    [`${log}/response$`, 200, reply],
    [`${log}$`, 200, { success: true, result: { id: "x" } }]
  ];
  const chunks = [
    { delta: { role: "assistant", reasoning_content: "think" } },
    { delta: { content: "Hel" } },
    { delta: { content: "lo", tool_calls: [{ index: 0, id: "c1", function: { name: "run", arguments: '{"a"' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: ":1}" } }] }, finish_reason: "tool_calls" }
  ];
  const message = {
    role: "assistant",
    content: "Hello",
    reasoning_content: "think",
    tool_calls: [{ id: "c1", type: "function", function: { name: "run", arguments: '{"a":1}' } }]
  };
  const joined = { choices: [{ index: 0, message, finish_reason: "tool_calls" }] };

  // Workers AI's logs hold the chunks as one JSON object; the SSE form reads the same.
  const asObject = { id: "r", object: "chat.completion.chunk", choices: chunks };
  const asSse = chunks.map((c) => `data: ${JSON.stringify({ choices: [c] })}\n\n`).join("") + "data: [DONE]\n\n";
  for (const reply of [asObject, asSse]) {
    const json = cf(["ai", "x", "--json"], stored(reply));
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).response, joined);

    const digest = cf(["ai", "x"], stored(reply));
    assert.equal(digest.status, 0, digest.stderr);
    assert.match(digest.stdout, /◀ REPLY: finish tool_calls\n\nHello\ntool_calls:/);
    assert.match(digest.stdout, /reasoning:\n {2}think/);
  }

  // Each choice is its own message, and a tool call's index is counted within its choice.
  const alternatives = {
    choices: [
      { index: 0, delta: { content: "A" } },
      { index: 1, delta: { content: "B", tool_calls: [{ index: 0, id: "b0", function: { name: "f", arguments: "" } }] } },
      { index: 0, delta: { tool_calls: [{ index: 0, id: "a0", function: { name: "g", arguments: "" } }] }, finish_reason: "tool_calls" },
      { index: 1, delta: {}, finish_reason: "stop" }
    ]
  };
  const both = JSON.parse(cf(["ai", "x", "--json"], stored(alternatives)).stdout).response.choices;
  assert.deepEqual(
    both.map((c) => [c.index, c.message.content, c.message.tool_calls.map((t) => t.id), c.finish_reason]),
    [
      [0, "A", ["a0"], "tool_calls"],
      [1, "B", ["b0"], "stop"]
    ]
  );

  // The body is redacted as it arrives, and a token split across two deltas is in neither.
  const split = { choices: [{ index: 0, delta: { content: "secret-" } }, { index: 0, delta: { content: "token" } }] };
  const cut = cf(["ai", "x", "--max", "7"], stored(split));
  assert.equal(cut.status, 0, cut.stderr);
  assert.doesNotMatch(cut.stdout, /secret-/);

  const unreadable = cf(["ai", "x"], stored("upstream said no"));
  assert.equal(unreadable.status, 0, unreadable.stderr);
  assert.match(unreadable.stdout, /◀ REPLY\nupstream said no/);
});

test("cf logs --app drops a fetch to a named entrypoint, and keeps every other origin, an alarm's lines among them", () => {
  const sent = (args) => {
    const r = cf(["logs", ...args, "--raw"], [["^workers/observability/telemetry/query$", 200, "$echo"]]);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).request.parameters.filters ?? [];
  };
  assert.deepEqual(sent([]), []);
  // The shape the telemetry API took, measured: a group is the one way to say "or" beside the
  // other filters, which it still ands with.
  assert.deepEqual(sent(["--app", "--grep", "dispatching"]), [
    { key: "$metadata.message", operation: "includes", value: "dispatching", type: "string" },
    {
      kind: "group",
      filterCombination: "or",
      filters: [
        { key: "$metadata.origin", operation: "neq", value: "fetch", type: "string" },
        { key: "$workers.entrypoint", operation: "is_null", type: "string" }
      ]
    }
  ]);
});

test("cf containers reads every page of an application's instances", () => {
  const instance = (id, digest, started) => ({
    id,
    image: `registry.cloudflare.com/acct/box@sha256:${digest}`,
    started_at: started,
    status: { state: "stopped", exit_code: 0 }
  });
  const routes = [
    ["instances\\?page_token=two$", 200, { result: { instances: [instance("i2", "bbbbbbbbb", "2026-01-01T00:00:00Z")] }, result_info: {} }],
    [
      "instances$",
      200,
      { result: { instances: [instance("i1", "aaaaaaaaa", "2026-01-02T00:00:00Z")] }, result_info: { next_page_token: "two" } }
    ],
    ["containers/applications$", 200, { success: true, result: [{ id: "app", name: "box" }] }]
  ];

  const json = cf(["containers", "--json"], routes);
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout)[0].instances.map((i) => i.id), ["i1", "i2"]);

  const digest = cf(["containers"], routes);
  assert.equal(digest.status, 0, digest.stderr);
  assert.match(digest.stdout, /aaaaaaa {2}1 instance .*\n {2}bbbbbbb {2}1 instance/);
  assert.doesNotMatch(digest.stdout, /further pages/);
});

const GH = join(SKILLS, "pull-requests", "scripts", "gh.mjs");

test("a GitHub remote names its owner in every spelling git accepts, and no other host does", async () => {
  const { githubOwner } = await import(pathToFileURL(GH).href);
  for (const [url, owner] of [
    ["https://github.com/Looping-AI/slack-gate.git", "Looping-AI"],
    ["https://github.com/dynamicagents/dev-gates", "dynamicagents"],
    ["https://someone@github.com/dynamicagents/dev-gates.git", "dynamicagents"],
    // What an `insteadOf` turns an HTTPS url into, and what `git remote get-url` reports.
    ["git@github.com:Looping-AI/coding-agents.git", "Looping-AI"],
    ["ssh://git@github.com/dynamicagents/dev-skills.git", "dynamicagents"],
    // A hostname is case-insensitive, so a remote typed with capitals is still GitHub's.
    ["https://GitHub.com/Looping-AI/coding-agents.git", "Looping-AI"],
    ["git@GITHUB.COM:Looping-AI/slack-gate.git", "Looping-AI"],
    // scp-like with no user, which ssh takes from its own config.
    ["github.com:Looping-AI/coding-agents.git", "Looping-AI"],
    // SSH over port 443, for a network that blocks port 22.
    ["ssh://git@ssh.github.com:443/Looping-AI/slack-gate.git", "Looping-AI"],
    ["git@ssh.github.com:dynamicagents/dev-skills.git", "dynamicagents"],
    // The scheme aliases git still takes for SSH.
    ["git+ssh://git@github.com/dynamicagents/dev-skills.git", "dynamicagents"],
    ["ssh+git://git@github.com/dynamicagents/dev-skills.git", "dynamicagents"],
    ["https://gitlab.com/dynamicagents/dev-gates.git", null],
    ["git@gitlab.com:dynamicagents/dev-gates.git", null],
    ["gitlab.com:dynamicagents/dev-gates.git", null],
    // Neither another GitHub host nor a host that only begins like GitHub's is a remote.
    ["https://gist.github.com/dynamicagents/0123abcd", null],
    ["https://github.com.example.com/dynamicagents/dev-gates.git", null],
    ["git@github.com.example.com:dynamicagents/dev-gates.git", null],
    ["../sub.git", null],
    ["", null]
  ]) {
    assert.equal(githubOwner(url), owner, url);
  }
});

/** What `parseRepo` makes of `value`, run from `cwd` in a process of its own. */
const parsedFrom = (cwd, value) => {
  const run = spawnSync(
    "node",
    [
      "--input-type=module",
      "-e",
      `import { parseRepo } from ${JSON.stringify(pathToFileURL(GH).href)};` +
        `console.log(JSON.stringify(parseRepo(${JSON.stringify(value)})));`
    ],
    { cwd, env, encoding: "utf8" }
  );
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
};

test("a bare repository name takes the owner of the repository it is named from", () => {
  const dir = scratch();
  try {
    const looping = join(dir, "app");
    git(["init", "-b", "main", looping], dir);
    git(["remote", "add", "origin", "https://github.com/Looping-AI/coding-agents.git"], looping);
    assert.deepEqual(parsedFrom(looping, "slack-gate"), { owner: "Looping-AI", name: "slack-gate" });
    // An explicit owner is never second-guessed.
    assert.deepEqual(parsedFrom(looping, "dynamicagents/dev-skills"), { owner: "dynamicagents", name: "dev-skills" });

    const local = join(dir, "local");
    git(["init", "-b", "main", local], dir);
    git(["remote", "add", "origin", "../sub.git"], local);
    assert.deepEqual(parsedFrom(local, "dev-skills"), { owner: "dynamicagents", name: "dev-skills" });

    const outside = join(dir, "outside");
    mkdirSync(outside);
    assert.deepEqual(parsedFrom(outside, "dev-skills"), { owner: "dynamicagents", name: "dev-skills" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
