#!/usr/bin/env node
// Validates a pull request body against `.github/PULL_REQUEST_TEMPLATE.md`.
//
// The template was advisory: `pr-sanitizer.yml` checked only the title, so a PR
// could arrive with an empty body — no prerequisites, no AI acknowledgment, no
// stated purpose — and every required check stayed green. Agents open PRs in
// this repository, and an unstated AI acknowledgment is exactly what the
// template exists to collect, so the body is gated the way the title already is.
//
// The check is deliberately narrow: headings are present, the template's own
// boxes are ticked, and the description says something. It does not judge
// whether the answers are true — that stays review's job (ADR-0031).
'use strict';

/** Headings the template must keep, normalised the same way `sections()` reads them. */
const REQUIRED_HEADINGS = [
  'prerequisites checklist',
  'ai acknowledgment',
  'what is the purpose of this pull request?',
  'description',
  'type of impact',
  'checklist',
];

/** A ticked box, with or without a leading bullet. */
const CHECKED_BOX = /^\s*(?:[-*]\s*)?\[[xX]\]/;

/** The description line the template ships with; it is a stub, not a description. */
const DESCRIPTION_STUB = /^Fixes #\[issue number\]$/;

function stripComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function normaliseHeading(line) {
  return line
    .replace(/^#{2,4}\s*/, '')
    .replace(/\s*\(.*\)\s*$/, '')
    .trim()
    .toLowerCase();
}

/** Splits a body into heading → lines, so a check only counts its own section. */
function sections(body) {
  const found = new Map();
  let current = null;
  for (const line of stripComments(body).replace(/\r\n/g, '\n').split('\n')) {
    if (/^#{2,4}\s/.test(line)) {
      current = normaliseHeading(line);
      if (!found.has(current)) found.set(current, []);
      continue;
    }
    if (current !== null) found.get(current).push(line);
  }
  return found;
}

function tickedBoxes(lines) {
  return lines.filter((line) => CHECKED_BOX.test(line)).length;
}

/**
 * @param {string} body The pull request body.
 * @returns {string[]} One message per unmet requirement; empty when the body passes.
 */
function checkPullRequestBody(body) {
  const text = typeof body === 'string' ? body : '';
  if (stripComments(text).trim() === '') {
    return ['the pull request body is empty; start from .github/PULL_REQUEST_TEMPLATE.md'];
  }

  const found = sections(text);
  const problems = [];

  const missing = REQUIRED_HEADINGS.filter((heading) => !found.has(heading));
  for (const heading of missing) problems.push(`missing the "${heading}" section of the pull request template`);

  const requirements = [
    { heading: 'prerequisites checklist', count: 2, described: 'both prerequisites' },
    { heading: 'ai acknowledgment', count: 1, described: 'at least one AI acknowledgment' },
    { heading: 'what is the purpose of this pull request?', count: 1, described: 'the pull request purpose' },
    { heading: 'type of impact', count: 1, described: 'at least one type of impact' },
    { heading: 'checklist', count: 1, described: 'at least one self-review item' },
  ];
  for (const requirement of requirements) {
    const lines = found.get(requirement.heading);
    if (lines === undefined) continue;
    if (tickedBoxes(lines) < requirement.count) {
      problems.push(`tick ${requirement.described} under "#### ${requirement.heading}"`);
    }
  }

  const description = found.get('description');
  const described = (description ?? [])
    .map((line) => line.trim())
    .filter((line) => line.length >= 15 && !DESCRIPTION_STUB.test(line));
  if (description !== undefined && described.length === 0) {
    problems.push('write a description: at least one sentence saying what the change does');
  }

  return problems;
}

function main() {
  const body = process.env.PR_BODY;
  if (body === undefined) {
    console.error('error: set PR_BODY to the pull request body (the workflow reads it from the event)');
    return 2;
  }

  const problems = checkPullRequestBody(body);
  if (problems.length === 0) {
    console.log('Pull request body matches .github/PULL_REQUEST_TEMPLATE.md.');
    return 0;
  }

  console.error('The pull request body does not satisfy .github/PULL_REQUEST_TEMPLATE.md:');
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error('');
  console.error('Edit the body on GitHub to fix this; the template has a box for each item above.');
  return 1;
}

module.exports = { checkPullRequestBody, sections, REQUIRED_HEADINGS, main };

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 2;
  }
}
