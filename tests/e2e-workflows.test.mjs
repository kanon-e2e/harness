import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { maxParallel, SETTINGS } from '../runner/sizing.mjs';
import { TOPIC } from '../janitor/janitor.mjs';
import { readWorkflows, workflowFiles, workflowText } from './helpers/workflows.mjs';

/**
 * The end-to-end workflows' shape (Kanon plan 0012 §5.2, §5.3, §7; harness #16): `e2e.yml`'s jobs,
 * their order and conditions; each pair, a `mint` that holds the key and a job handed only the
 * token; the `kanon` token read-only (decision 23 (b)); the `act` job running no Kanon code; and
 * the sizing and the timeouts held to runner/settings.json.
 */

const docs = readWorkflows();
const e2e = docs['e2e.yml'];
const PAIRS = ['kanon', 'act', 'model-key', 'janitor', 'author-label', 'author-dispatch'];
/** The App each pair's `mint` holds the key of: the driver's, but the Author's for its label (E10) and its dispatch (#123). */
const KEY_OF = (pair) => (pair.startsWith('author-') ? 'AUTHOR' : 'DRIVER');
const TOKEN_ACTION = /^actions\/create-github-app-token@[0-9a-f]{40}$/;
const SCENARIO_JOBS = ['kanon-1', 'act-1', 'kanon-2', 'act-2', 'kanon-3', 'act-3'];
const GATES = ['gate-2', 'gate-3'];
const RUNS_IF = "${{ !cancelled() && needs.start.result != 'failure' && needs.plan.outputs.go == 'true' }}";
/** Phase 2's and 3's scenario jobs run only the scenarios their gate kept, and only when it kept one (#62). */
const GATED_IF = (gate) => `\${{ !cancelled() && needs.start.result != 'failure' && needs.plan.outputs.go == 'true' && needs.${gate}.result == 'success' && needs.${gate}.outputs.scenarios != '[]' }}`;
const gateOf = (name) => (Number(name.split('-')[1]) > 1 ? `gate-${name.split('-')[1]}` : null);
const only = (o) => Object.values(o.jobs)[0];
const mintOf = (pair) => docs[`e2e-${pair}-run.yml`].jobs.mint.steps.find((s) => TOKEN_ACTION.test(s.uses ?? ''));
/**
 * The permissions a `create-github-app-token` step asks GitHub for, by GitHub's names: what the
 * pinned action forwards, every `INPUT_PERMISSION-*` it is given, from `with:` (`permission-*`)
 * or from the step's `env:`, lower-cased with `-` as `_` (its `get-permissions-from-inputs.js`).
 * By GitHub's names because a name GitHub doesn't grant fails the mint with a 422, and CI mints
 * nothing (#167: `variables` is no permission; `actions_variables` is).
 */
const permissionsOf = (step) => Object.fromEntries([
  ...Object.entries(step.with ?? {}).filter(([k]) => k.startsWith('permission-')).map(([k, v]) => [k.slice('permission-'.length), v]),
  ...Object.entries(step.env ?? {}).filter(([k]) => k.startsWith('INPUT_PERMISSION-')).map(([k, v]) => [k.slice('INPUT_PERMISSION-'.length), v]),
].map(([k, v]) => [k.toLowerCase().replaceAll('-', '_'), v]));

// GitHub's names for the repository and organisation permissions an installation token may ask
// for (the App permissions in the REST API's `POST /app/installations/{id}/access_tokens`). A
// name outside them fails the mint with a 422, which no CI run here can see (#167).
const GITHUB_PERMISSIONS = new Set([
  'actions', 'actions_variables', 'administration', 'checks', 'contents', 'deployments', 'environments',
  'issues', 'metadata', 'packages', 'pages', 'pull_requests', 'repository_hooks', 'secrets',
  'security_events', 'statuses', 'vulnerability_alerts', 'workflows', 'organization_administration', 'members',
]);

describe('every token a workflow mints asks only for permissions GitHub has (#167)', () => {
  it('MUTATION: each create-github-app-token step\'s permissions, as the action forwards them, are GitHub\'s names', () => {
    const asked = Object.entries(docs).flatMap(([file, doc]) => Object.entries(doc.jobs ?? {}).flatMap(([job, j]) => (j.steps ?? [])
      .filter((s) => TOKEN_ACTION.test(s.uses ?? ''))
      .flatMap((s) => Object.keys(permissionsOf(s)).map((p) => `${file} ${job}: ${p}`))));
    expect(asked.length).toBeGreaterThan(10);
    expect(asked.filter((a) => !GITHUB_PERMISSIONS.has(a.split(': ')[1]))).toEqual([]);
  });
});

describe('e2e.yml: its triggers, never a pull request (§7)', () => {
  it('runs on the poll\'s and the nightly\'s schedules, as runner/settings.json holds them, and on a dispatch of an exact release', () => {
    expect(Object.keys(e2e.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(e2e.on.schedule.map((s) => s.cron)).toEqual([SETTINGS.schedules.poll, SETTINGS.schedules.nightly]);
    expect(e2e.on.workflow_dispatch.inputs.release).toMatchObject({ required: true, type: 'string' });
    expect(Object.keys(e2e.on.workflow_dispatch.inputs).sort()).toEqual(['release', 'select']);
  });

  it('has no permissions of its own, and one concurrency group per release or schedule, from `github` and `inputs` only, never cancelling', () => {
    expect(e2e.permissions).toEqual({});
    expect(e2e.concurrency['cancel-in-progress']).toBe(false);
    const contexts = [...e2e.concurrency.group.matchAll(/\b([a-z_]+)\.[a-z_.]+/g)].map((m) => m[1]);
    expect(contexts.length).toBeGreaterThan(0);
    expect(contexts.every((c) => ['github', 'inputs'].includes(c))).toBe(true);
    expect(e2e.concurrency.group).toBe('e2e-${{ inputs.release || github.event.schedule }}');
  });

  it('the poll and the nightly sit in different groups, so a queued nightly isn\'t replaced by the next poll', () => {
    const group = (inputs, schedule) => e2e.concurrency.group.replace(/\$\{\{ inputs\.release \|\| github\.event\.schedule \}\}/, inputs.release || schedule);
    const poll = group({}, SETTINGS.schedules.poll);
    const nightly = group({}, SETTINGS.schedules.nightly);
    expect(poll).not.toBe(nightly);
    expect(group({ release: 'v0.41.0' }, '')).not.toBe(poll);
  });
});

describe('e2e.yml: the jobs of §5.2, in order', () => {
  it('holds exactly plan, start, provision, model-key, the six scenario jobs with a gate before phases 2 and 3, verdict and report', () => {
    expect(Object.keys(e2e.jobs)).toEqual(['plan', 'start', 'provision', 'model-key', 'kanon-1', 'act-1', 'gate-2', 'author-label', 'author-dispatch', 'kanon-2', 'act-2', 'gate-3', 'kanon-3', 'act-3', 'verdict', 'report']);
  });

  it('`plan` reads with the workflow\'s own token only, and records its marker before any repository is created', () => {
    expect(e2e.jobs.plan.permissions).toEqual({ actions: 'read', contents: 'read' });
    expect(e2e.jobs.plan.environment).toBeUndefined();
    const upload = e2e.jobs.plan.steps.find((s) => String(s.uses).startsWith('actions/upload-artifact@'));
    expect(upload).toMatchObject({ if: "steps.plan.outputs.go == 'true'", with: { name: '${{ steps.plan.outputs.marker }}' } });
    expect(upload.with['retention-days']).toBeGreaterThanOrEqual(SETTINGS.nightlyFloorDays + 1);
    expect(e2e.jobs.start.needs).toBe('plan');
    expect(e2e.jobs.provision.needs).toEqual(['plan', 'start']);
  });

  // An artifact belongs to the run, not the attempt, so "Re-run all jobs" uploads under a name the
  // first attempt already used: without `overwrite`, `plan`'s marker upload fails, `start` is
  // skipped, and the re-run isn't the one the README promises (#25). `plan`'s count of a
  // candidate's runs reads distinct `workflow_run.id`s, so a re-run's marker still counts once.
  it('every artifact the run and its jobs upload sets `overwrite: true`, so "Re-run all jobs" can upload it again (#25)', () => {
    const uploads = Object.entries(docs)
      .filter(([file]) => file === 'e2e.yml' || /^e2e-.*-job\.yml$/.test(file))
      .flatMap(([file, doc]) => Object.entries(doc.jobs ?? {}).flatMap(([job, j]) => (j.steps ?? [])
        .filter((s) => String(s.uses ?? '').startsWith('actions/upload-artifact@'))
        .map((s) => ({ at: `${file} ${job}: ${s.name}`, overwrite: s.with?.overwrite }))));
    expect(uploads.map((u) => u.at)).toEqual(expect.arrayContaining(["e2e.yml plan: Record the run's marker", 'e2e.yml verdict: Upload verdict.json']));
    expect(uploads.length).toBeGreaterThanOrEqual(6);
    for (const u of uploads) expect(u.overwrite, u.at).toBe(true);
  });

  it('`start` posts the check run only for a candidate\'s run that goes ahead', () => {
    expect(e2e.jobs.start.if).toBe("${{ needs.plan.outputs.go == 'true' && needs.plan.outputs.trigger == 'candidate' }}");
  });

  it('every scenario job runs unless the run was cancelled, `start` failed or `plan` said no; each needs the one before', () => {
    expect(e2e.jobs.provision.if).toBe(RUNS_IF);
    for (const name of ['provision', 'model-key']) expect(e2e.jobs[name].needs, name).toEqual(expect.arrayContaining(['plan', 'start']));
    expect(e2e.jobs['model-key'].if).toBe("${{ !cancelled() && needs.start.result != 'failure' && needs.plan.outputs.go == 'true' && needs.plan.outputs.model-scenarios != '[]' }}");
    const before = { 'kanon-1': 'model-key', 'act-1': 'kanon-1', 'gate-2': 'act-1', 'kanon-2': 'gate-2', 'act-2': 'kanon-2', 'gate-3': 'act-2', 'kanon-3': 'gate-3', 'act-3': 'kanon-3' };
    for (const name of GATES) {
      expect(e2e.jobs[name].if, name).toBe(RUNS_IF);
      expect(e2e.jobs[name].needs, name).toEqual(expect.arrayContaining(['plan', 'start', before[name]]));
    }
    for (const name of SCENARIO_JOBS) {
      const job = e2e.jobs[name];
      const gate = gateOf(name);
      expect(job.if, name).toBe(gate ? GATED_IF(gate) : RUNS_IF);
      expect(job.needs, name).toEqual(expect.arrayContaining(['plan', 'start', before[name], ...(gate ? [gate] : [])]));
      expect(job.strategy.matrix.scenario, name).toBe(gate ? `\${{ fromJSON(needs.${gate}.outputs.scenarios) }}` : '${{ fromJSON(needs.plan.outputs.scenarios) }}');
      const [kind, phase] = name.split('-');
      expect(job.uses, name).toBe(`./.github/workflows/e2e-${kind}-run.yml`);
      expect(job.with.phase, name).toBe(Number(phase));
      expect(job.with['repository-name'], name).toBe('e2e-${{ matrix.scenario.id }}-${{ github.run_id }}-${{ github.run_attempt }}');
      expect(job.secrets, name).toEqual({ DRIVER_APP_ID: '${{ secrets.DRIVER_APP_ID }}', DRIVER_APP_KEY: '${{ secrets.DRIVER_APP_KEY }}' });
    }
  });

  it('a phase-N job neither mints nor runs for a scenario with fewer than N phases, or one an earlier phase ended (#62)', () => {
    for (const gate of GATES) {
      const job = e2e.jobs[gate];
      const phase = gate.split('-')[1];
      expect(job.environment, gate).toBeUndefined();
      expect(job.permissions, gate).toEqual({ contents: 'read' });
      expect(JSON.stringify(job), gate).not.toMatch(/secrets\./);
      expect(job['timeout-minutes'], gate).toBe(SETTINGS.minutes.gate);
      expect(job.outputs.scenarios, gate).toBe('${{ steps.gate.outputs.scenarios }}');
      // It reads each scenario's repository with the workflow's token, never an artifact (#24, R2).
      expect(job.steps.filter((s) => String(s.uses).startsWith('actions/download-artifact@')), gate).toEqual([]);
      const decide = job.steps.find((s) => s.id === 'gate');
      expect(decide.run, gate).toBe('node runner/gate.mjs');
      expect(decide.env, gate).toEqual({ PHASE: Number(phase), SCENARIOS: '${{ needs.plan.outputs.scenarios }}', GH_TOKEN: '${{ github.token }}', ...(phase === '2' ? { AUTHOR_LABELS: '${{ needs.plan.outputs.author-labels }}', AUTHOR_DISPATCHES: '${{ needs.plan.outputs.author-dispatches }}' } : {}) });
      // Both of the phase's jobs, and so both of its mints, take their scenarios from the gate.
      for (const name of [`kanon-${phase}`, `act-${phase}`]) {
        expect(e2e.jobs[name].strategy.matrix.scenario, name).toBe(`\${{ fromJSON(needs.${gate}.outputs.scenarios) }}`);
        expect(e2e.jobs[name].if, name).toBe(GATED_IF(gate));
      }
    }
  });

  it('the real-model ledger gates `model-key` (E10): only the scenarios `plan` admitted get the model token; those it refused for their cost reach `verdict` as `skipped`', () => {
    expect(e2e.jobs.plan.outputs).toMatchObject({ 'model-scenarios': '${{ steps.plan.outputs.model-scenarios }}', skipped: '${{ steps.plan.outputs.skipped }}' });
    expect(e2e.jobs['model-key'].strategy.matrix.scenario).toBe('${{ fromJSON(needs.plan.outputs.model-scenarios) }}');
    const give = e2e.jobs.verdict.steps.find((s) => s.id === 'give');
    expect(give.env).toMatchObject({ SCENARIOS: '${{ needs.plan.outputs.scenarios }}', SKIPPED: '${{ needs.plan.outputs.skipped }}' });
  });

  it('`verdict` waits for every scenario job and runs unless cancelled; `report` runs whenever `start` posted a check run', () => {
    expect(e2e.jobs.verdict.needs).toEqual(expect.arrayContaining(['plan', 'start', 'provision', 'model-key', ...SCENARIO_JOBS, ...GATES]));
    expect(e2e.jobs.verdict.if).toBe("${{ !cancelled() && needs.plan.outputs.go == 'true' }}");
    expect(e2e.jobs.report.needs).toEqual(['plan', 'start', 'verdict']);
    expect(e2e.jobs.report.if).toBe("${{ always() && needs.start.result == 'success' }}");
  });

  it('the jobs that hold a key run nothing but the token action and `gh`: no checkout, no harness code', () => {
    for (const name of ['start', 'provision', 'report']) {
      for (const s of e2e.jobs[name].steps) {
        if (s.uses) expect(s.uses, `${name}: ${s.uses}`).toMatch(/^actions\/(create-github-app-token|download-artifact)@[0-9a-f]{40}$/);
        else expect(s.run, name).not.toMatch(/\bnode\b|\bnpx\b|\bnpm\b|runner\//);
      }
    }
  });

  it('`provision` writes only the Apps the scenario lists, under the names Kanon\'s callers map', () => {
    const write = e2e.jobs.provision.steps.find((s) => s.name === 'Write the scenario\'s test Apps\' secrets');
    for (const app of ['author', 'judge', 'releaser']) {
      const upper = app.toUpperCase();
      expect(write.env[`${upper}_ID`]).toBe(`\${{ contains(matrix.scenario.apps, '${app}') && secrets.${upper}_APP_ID || '' }}`);
      expect(write.env[`${upper}_KEY`]).toBe(`\${{ contains(matrix.scenario.apps, '${app}') && secrets.${upper}_APP_KEY || '' }}`);
    }
    expect(write.run).toMatch(/_APP_PRIVATE_KEY/);
    expect(JSON.stringify(e2e.jobs.provision)).not.toMatch(/CLAUDE|OAUTH|ANTHROPIC/i);
    expect(e2e.jobs.provision.steps.at(-1).run).toMatch(/kanon-e2e-provisioned/);
  });

  // MUTATION (#167): the deploy targets are written for every scenario, under another name, with
  // another token, or after the repository is marked provisioned, and this test turns red.
  it('MUTATION: `provision` writes `deployTargets` as the variable `KANON_DEPLOY_TARGETS` only for a scenario that sets it, with the repository token\'s Variables write (#167)', () => {
    const steps = e2e.jobs.provision.steps;
    const i = steps.findIndex((s) => s.name === 'Write the deploy targets variable (deployTargets)');
    expect(i).toBeGreaterThan(-1);
    expect(i).toBeLessThan(steps.length - 1);
    const step = steps[i];
    expect(step.if).toBe('${{ matrix.scenario.deployTargets != null }}');
    expect(step.env).toEqual({ GH_TOKEN: '${{ steps.repo.outputs.token }}', TARGETS: '${{ toJSON(matrix.scenario.deployTargets) }}' });
    expect(step.run).toMatch(/gh variable set KANON_DEPLOY_TARGETS -R "\$ORG\/\$REPO_NAME" --body "\$\(printf %s "\$TARGETS" \| jq -c \.\)"/);
    expect(permissionsOf(steps.find((s) => s.id === 'repo'))).toEqual({ secrets: 'write', administration: 'write', actions_variables: 'write' });
    // No other step or job writes a variable.
    expect(steps.filter((s) => /gh variable set/.test(JSON.stringify(s)))).toEqual([step]);
    expect(Object.entries(e2e.jobs).filter(([n, j]) => n !== 'provision' && /variable set/.test(JSON.stringify(j)))).toEqual([]);
  });

  // MUTATION (#123): the dead webhook is written for every scenario, or under another name, or with
  // a URL Kanon's Slack hook would refuse by shape, and this test turns red.
  it('MUTATION: `provision` writes the dead chat webhook as `KANON_CHAT_PROJECT_DIGEST` only for a scenario with `chatPlaceholder`, before marking it provisioned (#123)', () => {
    const steps = e2e.jobs.provision.steps;
    const i = steps.findIndex((s) => s.name === 'Write the dead chat webhook (chatPlaceholder)');
    expect(i).toBeGreaterThan(-1);
    expect(i).toBe(steps.length - 2);
    const step = steps[i];
    expect(step.if).toBe('${{ matrix.scenario.chatPlaceholder == true }}');
    expect(step.env).toEqual({ GH_TOKEN: '${{ steps.repo.outputs.token }}', PLACEHOLDER: 'https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX' });
    expect(step.env.PLACEHOLDER).toMatch(/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_/-]+$/);
    expect(step.run).toMatch(/printf %s "\$PLACEHOLDER" \| gh secret set KANON_CHAT_PROJECT_DIGEST -R "\$ORG\/\$REPO_NAME"/);
    // It is the only step that writes a chat secret, and no other job writes one.
    expect(steps.filter((s) => /KANON_CHAT_/.test(JSON.stringify(s)))).toEqual([step]);
    expect(Object.entries(e2e.jobs).filter(([n, j]) => n !== 'provision' && /KANON_CHAT_/.test(JSON.stringify(j)))).toEqual([]);
  });
});

describe('the sizing and the timeouts follow runner/settings.json', () => {
  it('every matrix runs at maxParallel(), with fail-fast off, and says where the number comes from', () => {
    const matrixJobs = Object.entries(e2e.jobs).filter(([, j]) => j.strategy);
    expect(matrixJobs.map(([n]) => n)).toEqual(['provision', 'model-key', 'kanon-1', 'act-1', 'author-label', 'author-dispatch', 'kanon-2', 'act-2', 'kanon-3', 'act-3']);
    for (const [name, job] of matrixJobs) {
      expect(job.strategy['max-parallel'], name).toBe(maxParallel());
      expect(job.strategy['fail-fast'], name).toBe(false);
    }
    const lines = workflowText('e2e.yml').split('\n').filter((l) => /max-parallel:/.test(l));
    expect(lines).toHaveLength(matrixJobs.length);
    for (const l of lines) expect(l).toMatch(/# maxParallel\(\) in runner\/sizing\.mjs/);
  });

  it('each job\'s timeout-minutes is the setting\'s', () => {
    expect(e2e.jobs.provision['timeout-minutes']).toBe(SETTINGS.minutes.provision);
    for (const pair of PAIRS) expect(docs[`e2e-${pair}-run.yml`].jobs.mint['timeout-minutes'], pair).toBe(SETTINGS.minutes.mint);
    expect(only(docs['e2e-model-key-job.yml'])['timeout-minutes']).toBe(SETTINGS.minutes.modelKey);
    expect(only(docs['e2e-author-label-job.yml'])['timeout-minutes']).toBe(SETTINGS.minutes.authorLabel);
    expect(only(docs['e2e-author-dispatch-job.yml'])['timeout-minutes']).toBe(SETTINGS.minutes.authorDispatch);
    expect(only(docs['e2e-kanon-job.yml'])['timeout-minutes']).toBe(SETTINGS.minutes.kanon);
    expect(only(docs['e2e-act-job.yml'])['timeout-minutes']).toBe(SETTINGS.minutes.act);
  });
});

describe('the organisation, the harness, Kanon and the check run\'s name follow runner/settings.json (#189)', () => {
  const { organisation: ORG, harness: HARNESS, kanon: KANON, checkName: CHECK } = SETTINGS;
  const [KANON_OWNER, KANON_REPO] = KANON.split('/');
  /** Each place a workflow repeats one of the four, by file: a fragment its line holds, built from the setting. */
  const HELD = [
    ['e2e.yml', `repos/${KANON}/check-runs -f name=${CHECK} `],
    ['e2e.yml', `ORG: ${ORG}`],
    ['e2e.yml', `owner: ${ORG}`],
    ['e2e.yml', `owner: ${ORG}`],
    ['e2e.yml', `"repos/${KANON}/contents/.github/workflows/release.yml?ref=$RELEASE"`],
    ['e2e.yml', `[[ $issue =~ ^https://github\\.com/${HARNESS.replaceAll('.', '\\.')}/issues/[0-9]{1,10}$ ]]`],
    ['e2e.yml', `"repos/${KANON}/check-runs/$ID"`],
    ...PAIRS.map((pair) => [`e2e-${pair}-run.yml`, `owner: ${ORG}`]),
    ...['model-key', 'author-label', 'author-dispatch'].map((pair) => [`e2e-${pair}-job.yml`, `REPOSITORY: ${ORG}/\${{ inputs.repository-name }}`]),
    ['e2e-author-label-job.yml', `head=${ORG}:$HEAD`],
    ['upgrade-signal.yml', `kanon='${KANON}'`],
    ['upgrade-signal.yml', `"github:${KANON}#$pins"`],
  ];
  const token = (v) => new RegExp(`(?<![\\w.-])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
  const VALUES = [ORG, HARNESS, KANON, CHECK].map(token);
  // Not one of the four, though it reads as the organisation's name: the janitor's topic, and
  // the pins of Kanon's callers, which GitHub reads before any expression and Kanon's upgrade rewrites.
  const NOT_A_SETTING = [new RegExp(`names\\[\\]=${TOPIC}'|the ${TOPIC} topic`), new RegExp(`^(- )?uses: ${KANON}/`)];

  it('MUTATION: every line a workflow names one of them on is a place held here, and each place holds the setting\'s value', () => {
    const found = workflowFiles().flatMap((f) => workflowText(f).split('\n').map((l) => l.trim())
      .filter((l) => !l.startsWith('#') && VALUES.some((v) => v.test(l)) && !NOT_A_SETTING.some((n) => n.test(l)))
      .map((l) => [f, l]));
    expect(found.length).toBeGreaterThan(10);
    const unheld = [...HELD];
    const stray = found.filter(([f, l]) => {
      const i = unheld.findIndex(([hf, fragment]) => hf === f && l.includes(fragment));
      if (i === -1) return true;
      unheld.splice(i, 1);
      return false;
    });
    // `stray`: a line naming one of them that no test holds; `unheld`: a place that doesn't say the setting's value.
    expect({ stray, unheld }).toEqual({ stray: [], unheld: [] });
  });

  it('the Reporter\'s two mints are for Kanon\'s repository, and every other mint is for the organisation', () => {
    const mints = Object.entries(docs).flatMap(([f, doc]) => Object.entries(doc.jobs ?? {}).flatMap(([job, j]) => (j.steps ?? [])
      .filter((s) => TOKEN_ACTION.test(s.uses ?? '')).map((s) => [`${f} ${job}`, s.with])));
    const reporter = mints.filter(([, w]) => w['app-id'] === '${{ secrets.REPORTER_APP_ID }}');
    expect(reporter.map(([at]) => at)).toEqual(['e2e.yml start', 'e2e.yml report']);
    for (const [at, w] of reporter) expect(w, at).toMatchObject({ owner: KANON_OWNER, repositories: KANON_REPO });
    const others = mints.filter(([, w]) => w['app-id'] !== '${{ secrets.REPORTER_APP_ID }}');
    expect(others.length).toBeGreaterThan(PAIRS.length);
    for (const [at, w] of others) expect(w.owner, at).toBe(ORG);
  });
});

describe('each pair: a `mint` that holds the key, and a job handed only the token (Kanon\'s spine)', () => {
  for (const pair of PAIRS) {
    it(`e2e-${pair}-run.yml mints in \`e2e\`, seals, and calls its job with the token`, () => {
      const run = docs[`e2e-${pair}-run.yml`];
      expect(Object.keys(run.jobs)).toEqual(['mint', 'job']);
      const { mint, job } = run.jobs;
      expect(mint.environment).toBe('e2e');
      expect(mint.permissions).toEqual({});
      expect(mint.steps).toHaveLength(2);
      expect(mint.steps[0].uses).toMatch(TOKEN_ACTION);
      expect(mint.steps[0].with).toMatchObject({ 'app-id': `\${{ secrets.${KEY_OF(pair)}_APP_ID }}`, 'private-key': `\${{ secrets.${KEY_OF(pair)}_APP_KEY }}`, owner: SETTINGS.organisation, 'skip-token-revoke': 'true' });
      expect(mint.steps[1].run).toMatch(/od -An -v -tx1/);
      expect(mint.outputs.attempt).toBe('${{ github.run_attempt }}');
      expect(job).toMatchObject({ needs: 'mint', if: '${{ !cancelled() }}', uses: `./.github/workflows/e2e-${pair}-job.yml` });
      expect(job.with['mint-attempt']).toBe('${{ needs.mint.outputs.attempt }}');
      expect(job.secrets['app-token']).toBe('${{ needs.mint.outputs.sealed }}');
      expect(Object.keys(run.on.workflow_call.secrets)).toEqual([`${KEY_OF(pair)}_APP_ID`, `${KEY_OF(pair)}_APP_KEY`, ...(pair === 'model-key' ? ['E2E_CLAUDE_CODE_OAUTH_TOKEN'] : [])]);
    });

    it(`e2e-${pair}-job.yml is one job: it receives the token first, refusing an earlier attempt's, and revokes it last, always`, () => {
      const doc = docs[`e2e-${pair}-job.yml`];
      expect(Object.keys(doc.jobs)).toHaveLength(1);
      const steps = only(doc).steps;
      expect(steps[0]).toMatchObject({ name: 'Receive the App token', id: 'app-token' });
      expect(steps[0].run).toMatch(/MINT_ATTEMPT" != "\$RUN_ATTEMPT/);
      expect(steps[0].run).toMatch(/::add-mask::/);
      expect(steps.at(-1)).toMatchObject({ name: 'Revoke the App token', if: '${{ always() }}' });
      expect(steps.at(-1).run).toMatch(/-X DELETE[\s\S]*\/installation\/token/);
      const reading = steps.filter((s) => JSON.stringify(s).includes('secrets.app-token'));
      expect(reading).toEqual([steps[0], steps.at(-1)]);
      expect(doc.on.workflow_call.secrets['app-token'].required).toBe(true);
    });
  }

  it('the `kanon` token is read-only: no write, no Workflows, no Secrets (decision 23 (b))', () => {
    const perms = permissionsOf(mintOf('kanon'));
    // Variables read (#167): doctor's `deploy-targets` check lists the repository's variables.
    expect(perms).toEqual({ contents: 'read', issues: 'read', pull_requests: 'read', actions: 'read', administration: 'read', actions_variables: 'read' });
    expect(mintOf('kanon').with.repositories).toBe('${{ inputs.repository-name }}');
  });

  it('the `act` token is scoped to the one repository, with what pushing, merging, `repo.apply` and ending it take', () => {
    expect(mintOf('act').with.repositories).toBe('${{ inputs.repository-name }}');
    expect(permissionsOf(mintOf('act'))).toEqual({
      contents: 'write', workflows: 'write', issues: 'write', pull_requests: 'write', actions: 'write', administration: 'write', secrets: 'read', checks: 'read',
    });
  });

  it('the model-key token writes secrets only, to the one repository; the janitor\'s deletes across the organisation', () => {
    expect(permissionsOf(mintOf('model-key'))).toEqual({ secrets: 'write' });
    expect(mintOf('model-key').with.repositories).toBe('${{ inputs.repository-name }}');
    expect(permissionsOf(mintOf('janitor'))).toEqual({ administration: 'write' });
  });

  it('the Author\'s label token is for the one repository: Issues and Pull requests write (E10)', () => {
    expect(permissionsOf(mintOf('author-label'))).toEqual({ issues: 'write', pull_requests: 'write' });
    expect(mintOf('author-label').with.repositories).toBe('${{ inputs.repository-name }}');
  });

  it('MUTATION: the Author\'s dispatch token is for the one repository: Actions write, and nothing more (#123)', () => {
    expect(permissionsOf(mintOf('author-dispatch'))).toEqual({ actions: 'write' });
    expect(mintOf('author-dispatch').with.repositories).toBe('${{ inputs.repository-name }}');
  });

  it('MUTATION: docs/jobs.md records the Author\'s Actions write as a dated change to plan 0012 §5.2 and §11, with what a leak can do (#123)', () => {
    const jobs = readFileSync('docs/jobs.md', 'utf8');
    const leak = jobs.split('\n').find((l) => l.startsWith('**A second change to plan 0012 §5.2 and §11**'));
    expect(leak).toMatch(/the Owner, 2026-10-25, #123/);
    expect(leak).toMatch(/Actions write/);
    expect(leak).toMatch(/cancel or re-run its runs/);
  });

  // #108: the narrowing to one permission isn't verified against a live mint, so both stay, and
  // docs/jobs.md names what that costs: a leak can review as the Author, approving included.
  it('MUTATION: docs/jobs.md names what a leak of the label token can do, reviews included, and why both permissions stay (#108)', () => {
    const jobs = readFileSync('docs/jobs.md', 'utf8');
    const leak = jobs.split('\n').find((l) => l.startsWith('**A change to plan 0012 §5.2 and §11**'));
    expect(leak).toMatch(/submit a review on a pull request as the Author, an approval included/);
    expect(leak).toMatch(/A stated limit \(#108\)/);
    expect(leak).toMatch(/not been checked against a live mint/);
  });
});

describe('the `kanon` and `act` jobs (§5.2)', () => {
  const kanon = only(docs['e2e-kanon-job.yml']);
  const act = only(docs['e2e-act-job.yml']);
  const runStep = (job) => job.steps.find((s) => s.run === 'node runner/run.mjs');

  it('the `kanon` job runs the kanon segment with the read-only token, and uploads its tree and its state', () => {
    expect(runStep(kanon).env).toMatchObject({ SEGMENT: 'kanon', GH_TOKEN: '${{ steps.app-token.outputs.token }}' });
    const tree = kanon.steps.find((s) => s.with?.name === 'e2e-tree-${{ inputs.scenario }}-kanon-${{ inputs.phase }}');
    expect(tree.with).toMatchObject({ path: '${{ runner.temp }}/e2e/work/clone', 'include-hidden-files': true });
    expect(kanon.steps.some((s) => s.with?.name === 'e2e-state-${{ inputs.scenario }}-kanon-${{ inputs.phase }}')).toBe(true);
  });

  it('the `act` job runs no Kanon code: the act segment only, and nothing that fetches or runs Kanon', () => {
    expect(runStep(act).env).toMatchObject({ SEGMENT: 'act' });
    const text = workflowText('e2e-act-job.yml');
    expect(text).not.toMatch(/\bnpx\b|\bnpm\b|yedeya-labs\/kanon/);
    for (const s of act.steps) if (s.run) expect(s.run).toMatch(/^node runner\/run\.mjs$|Receive|App token|curl|^echo "This job finalized the scenario, which reads (pass|fail|infra)\."$/);
  });

  it('the `act` job unpacks the tree into a scratch directory, which only the runner reads, as data', () => {
    const download = act.steps.find((s) => s.with?.name === 'e2e-tree-${{ inputs.scenario }}-kanon-${{ inputs.phase }}');
    expect(download.with.path).toBe('${{ runner.temp }}/e2e/scratch');
    expect(runStep(act).env.TREE_DIR).toBe(download.with.path);
    expect(runStep(act).env.WORK).not.toContain('scratch');
  });

  it('the `act` job uploads the result only when it finalized the scenario', () => {
    const upload = act.steps.find((s) => s.with?.name === 'kanon-e2e-result-${{ inputs.scenario }}');
    expect(upload.if).toBe("${{ always() && steps.run.outputs.finalized == 'true' }}");
  });

  it('`verdict` reads the run\'s jobs list, where each `act` job\'s result step is recorded, with `actions: read` and no more (#24, R3)', () => {
    expect(e2e.jobs.verdict.permissions).toEqual({ actions: 'read', contents: 'read', issues: 'write' });
    expect(e2e.jobs.verdict.steps.find((s) => s.id === 'give').env).toMatchObject({ GH_TOKEN: '${{ github.token }}' });
  });

  it('the Author\'s label job is three steps with no environment: receive, label with `gh`, revoke; no checkout, no harness or Kanon code (K-AGENT-50)', () => {
    const job = only(docs['e2e-author-label-job.yml']);
    expect(job.environment).toBeUndefined();
    expect(job.permissions).toEqual({});
    expect(job.steps).toHaveLength(3);
    expect(job.steps.every((s) => s.uses === undefined)).toBe(true);
    expect(job.steps[1].run).toMatch(/gh api -X POST "repos\/\$REPOSITORY\/issues\/\$number\/labels" -f "labels\[\]=\$LABEL"/);
    expect(job.steps.map((x) => x.run).join('\n')).not.toMatch(/\bnode\b|\bnpx\b|\bnpm\b|runner\/|yedeya-labs\/kanon|checkout/);
    expect(JSON.stringify(docs['e2e-author-label-run.yml'])).not.toMatch(/DRIVER|JUDGE|RELEASER|CLAUDE/);
  });

  // MUTATION (#108): an `author-label` matrix read from `plan` again mints the Author's token for a
  // repository an `infra` in phase 1 deleted, and this test turns red.
  it('MUTATION: `author-label` runs after `gate-2`, for the scenarios `plan` names that `gate-2` kept, and phase 2 waits for it (E10, #108)', () => {
    const job = e2e.jobs['author-label'];
    expect(job.needs).toEqual(['plan', 'start', 'gate-2']);
    expect(job.if).toBe("${{ !cancelled() && needs.start.result != 'failure' && needs.plan.outputs.go == 'true' && needs.gate-2.result == 'success' && needs.gate-2.outputs.author-labels != '[]' }}");
    expect(job.strategy.matrix.scenario).toBe('${{ fromJSON(needs.gate-2.outputs.author-labels) }}');
    expect(job.secrets).toEqual({ AUTHOR_APP_ID: '${{ secrets.AUTHOR_APP_ID }}', AUTHOR_APP_KEY: '${{ secrets.AUTHOR_APP_KEY }}' });
    expect(e2e.jobs.plan.outputs['author-labels']).toBe('${{ steps.plan.outputs.author-labels }}');
    // gate-2 reads `plan`'s labels, and hands on only those of the scenarios it kept.
    const gate2 = e2e.jobs['gate-2'];
    expect(gate2.needs).not.toContain('author-label');
    expect(gate2.outputs['author-labels']).toBe('${{ steps.gate.outputs.author-labels }}');
    expect(gate2.steps.find((s) => s.id === 'gate').env.AUTHOR_LABELS).toBe('${{ needs.plan.outputs.author-labels }}');
    // Phase 2 starts only once the label is applied, or skipped.
    for (const name of ['kanon-2', 'act-2']) expect(e2e.jobs[name].needs, name).toContain('author-label');
  });

  it('the Author\'s dispatch job is three steps with no environment: receive, dispatch with `gh` on the default branch, revoke; no checkout, no harness or Kanon code (K-AGENT-50)', () => {
    const job = only(docs['e2e-author-dispatch-job.yml']);
    expect(job.environment).toBeUndefined();
    expect(job.permissions).toEqual({});
    expect(job.steps).toHaveLength(3);
    expect(job.steps.every((s) => s.uses === undefined)).toBe(true);
    expect(job.steps[1].run).toMatch(/gh api -X POST "repos\/\$REPOSITORY\/actions\/workflows\/\$WORKFLOW\/dispatches" -f "ref=\$branch"/);
    expect(job.steps[1].run).toMatch(/\.default_branch/);
    expect(job.steps.map((x) => x.run).join('\n')).not.toMatch(/\bnode\b|\bnpx\b|\bnpm\b|runner\/|yedeya-labs\/kanon|checkout/);
    expect(JSON.stringify(docs['e2e-author-dispatch-run.yml'])).not.toMatch(/DRIVER|JUDGE|RELEASER|CLAUDE/);
  });

  // MUTATION (#123): an `author-dispatch` matrix read from `plan` would mint the Author's token for
  // a repository phase 1 ended, and phase 2 not waiting would race the dispatch.
  it('MUTATION: `author-dispatch` runs after `gate-2`, for the scenarios `plan` names that `gate-2` kept, and phase 2 waits for it (#123)', () => {
    const job = e2e.jobs['author-dispatch'];
    expect(job.needs).toEqual(['plan', 'start', 'gate-2']);
    expect(job.if).toBe("${{ !cancelled() && needs.start.result != 'failure' && needs.plan.outputs.go == 'true' && needs.gate-2.result == 'success' && needs.gate-2.outputs.author-dispatches != '[]' }}");
    expect(job.strategy.matrix.scenario).toBe('${{ fromJSON(needs.gate-2.outputs.author-dispatches) }}');
    expect(job.uses).toBe('./.github/workflows/e2e-author-dispatch-run.yml');
    expect(job.with).toEqual({ 'repository-name': 'e2e-${{ matrix.scenario.id }}-${{ github.run_id }}-${{ github.run_attempt }}', workflow: '${{ matrix.scenario.workflow }}' });
    expect(job.secrets).toEqual({ AUTHOR_APP_ID: '${{ secrets.AUTHOR_APP_ID }}', AUTHOR_APP_KEY: '${{ secrets.AUTHOR_APP_KEY }}' });
    expect(e2e.jobs.plan.outputs['author-dispatches']).toBe('${{ steps.plan.outputs.author-dispatches }}');
    const gate2 = e2e.jobs['gate-2'];
    expect(gate2.needs).not.toContain('author-dispatch');
    expect(gate2.outputs['author-dispatches']).toBe('${{ steps.gate.outputs.author-dispatches }}');
    for (const name of ['kanon-2', 'act-2']) expect(e2e.jobs[name].needs, name).toContain('author-dispatch');
  });

  it('the model-key job is three steps in `e2e-model`: receive, write the token, revoke; only the second reads the model token', () => {
    const job = only(docs['e2e-model-key-job.yml']);
    expect(job.environment).toBe('e2e-model');
    expect(job.steps).toHaveLength(3);
    expect(job.steps.filter((s) => JSON.stringify(s).includes('E2E_CLAUDE_CODE_OAUTH_TOKEN'))).toEqual([job.steps[1]]);
    expect(job.steps[1].run).toMatch(/gh secret set CLAUDE_CODE_OAUTH_TOKEN/);
  });

  // e2e-model held CLAUDE_CODE_OAUTH_TOKEN while the job read E2E_CLAUDE_CODE_OAUTH_TOKEN (#160).
  it('MUTATION: docs/jobs.md\'s model-key row names the secret the job reads as what `e2e-model` must hold (#160)', () => {
    const read = only(docs['e2e-model-key-job.yml']).steps[1].env.MODEL_TOKEN.match(/^\$\{\{ secrets\.(\w+) \}\}$/)[1];
    const row = readFileSync('docs/jobs.md', 'utf8').split('\n').find((l) => l.startsWith('| `model-key` |'));
    expect(row).toContain(`\`e2e-model\` must hold \`${read}\``);
    expect(row).toMatch(/claude setup-token/);
  });
});

describe('the janitor\'s workflow (§5.3)', () => {
  it('runs hourly and on a dispatch, through its pair, and runs janitor/janitor.mjs', () => {
    const w = docs['e2e-janitor.yml'];
    expect(w.on.schedule).toEqual([{ cron: expect.stringMatching(/^\d{1,2} \* \* \* \*$/) }]);
    expect(Object.keys(w.on)).toEqual(['schedule', 'workflow_dispatch']);
    expect(w.jobs.janitor.uses).toBe('./.github/workflows/e2e-janitor-run.yml');
    expect(only(docs['e2e-janitor-job.yml']).steps.some((s) => s.run === 'node janitor/janitor.mjs')).toBe(true);
  });
});

describe('every action the e2e workflows use is pinned to a commit', () => {
  it('holds for each e2e*.yml', () => {
    const unpinned = Object.entries(docs).filter(([f]) => f.startsWith('e2e')).flatMap(([f, d]) => Object.values(d.jobs).flatMap((j) => (j.steps ?? [])
      .filter((s) => s.uses && !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(s.uses)).map((s) => `${f}: ${s.uses}`)));
    expect(unpinned).toEqual([]);
  });
});
