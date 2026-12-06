/**
 * The pull request template used to be advisory. `pr-sanitizer.yml` validated
 * only the title, so an agent could open a PR with an empty body — no
 * prerequisites, no AI acknowledgment, no stated purpose — and every required
 * check stayed green. These tests pin the body gate and keep it in step with
 * the template it reads.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'module';

const root = path.resolve(__dirname, '..');
const TEMPLATE = path.join(root, '.github/PULL_REQUEST_TEMPLATE.md');
const WORKFLOW = path.join(root, '.github/workflows/pr-sanitizer.yml');

type PrBodyModule = {
  checkPullRequestBody(body: string): string[];
  sections(body: string): Map<string, string[]>;
  REQUIRED_HEADINGS: string[];
};

const { checkPullRequestBody, sections, REQUIRED_HEADINGS } = createRequire(__filename)(
  '../scripts/check-pr-body.js',
) as PrBodyModule;

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

/** The template as an author who reads it would fill it in. */
function filledTemplate(): string {
  return read(TEMPLATE)
    .replace(/\[ \]/g, '[x]')
    .replace('Fixes #[issue number]', 'Fixes #672: gate the pull request body.');
}

describe('the pull request body is gated like the title', () => {
  test('rejects the shipped template, because none of its boxes are ticked', () => {
    const problems = checkPullRequestBody(read(TEMPLATE));
    assert.ok(problems.length > 0, 'an unfilled template must not pass');
    assert.ok(
      problems.some((problem) => problem.includes('tick')),
      `expected a tick complaint, got: ${problems.join('; ')}`,
    );
  });

  test('accepts a body that answers every section', () => {
    assert.deepStrictEqual(checkPullRequestBody(filledTemplate()), []);
  });

  test('accepts either checkbox spelling', () => {
    assert.deepStrictEqual(checkPullRequestBody(filledTemplate().replace(/\[x\]/g, '[X]')), []);
  });

  test('names the section that is missing', () => {
    const withoutAi = filledTemplate().replace(/#### AI acknowledgment[\s\S]*?(?=####)/, '');
    const problems = checkPullRequestBody(withoutAi);
    assert.ok(
      problems.some((problem) => problem.includes('ai acknowledgment')),
      `expected the AI acknowledgment to be named, got: ${problems.join('; ')}`,
    );
  });

  test('rejects a body that keeps the headings but ticks nothing', () => {
    const hollow = filledTemplate().replace(/\[x\]/g, '[ ]');
    const problems = checkPullRequestBody(hollow);
    assert.ok(problems.length >= REQUIRED_HEADINGS.length - 1, `expected tick complaints, got: ${problems.join('; ')}`);
  });

  test('rejects an empty body and a body with no description', () => {
    assert.ok(checkPullRequestBody('').length > 0, 'an empty body must not pass');
    const noDescription = filledTemplate().replace('Fixes #672: gate the pull request body.', '');
    assert.ok(
      checkPullRequestBody(noDescription).some((problem) => problem.includes('description')),
      'a body with no description must be rejected',
    );
  });

  test('the template still carries every heading the gate requires', () => {
    const headings = [...sections(read(TEMPLATE)).keys()];
    for (const required of REQUIRED_HEADINGS) {
      assert.ok(headings.includes(required), `the template no longer has "${required}"`);
    }
  });

  test('the workflow runs the validator against the base commit, never the pull request head', () => {
    const workflow = read(WORKFLOW);
    assert.match(workflow, /scripts\/check-pr-body\.js/, 'the workflow does not run the validator');
    assert.match(workflow, /PR_BODY:/, 'the workflow does not pass the pull request body');
    assert.match(
      workflow,
      /ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/,
      'the validator must be checked out from the base commit',
    );
    assert.doesNotMatch(
      workflow,
      /github\.event\.pull_request\.head/,
      'the validator must never read the pull request head',
    );
  });
});
