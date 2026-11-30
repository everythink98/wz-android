import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkStateModelReview, stateModelReviewIssues } from '../../scripts/check-state-model-review.mjs';

const reviewed = {
  id: 'one',
  owner: 'one.ts',
  kind: 'workflow',
  action: 'refactor',
  batch: 3,
  invariant: 'Only the current request can publish.',
  consumer: 'request completion',
  cannotDerive: 'A URL does not identify the current request.',
  tests: ['tests/tooling/state-model-review.test.ts'],
  evidenceGap: '',
  implementation: {
    batch: 'B03',
    outcome: 'whole',
    delivered: 'The queue owns cancellation and completion.',
    residualControlAuthority: [],
    validation: 'docs/state-model-refactor.md#b03'
  }
};
const expected = [{ id: reviewed.id, owner: reviewed.owner }];

describe('retained model review', () => {
  it('keeps all 375 historical findings identifiable alongside the current invariant evidence', () => {
    type Finding = { id: string; status: string; owner: string; property: string; argument: string; boundary: string };
    const audit: {
      historical: Finding[];
      early: Finding[];
      additional: Finding[];
      productionChanges: { groups: { id: string }[]; paths: { path: string; property: string }[] };
    } = JSON.parse(readFileSync('docs/state-invariant-audit.json', 'utf8'));
    const csv = readFileSync('docs/state-machine-batches.csv', 'utf8');
    const expected = [...csv.matchAll(/^"P\d+","([^"]+)"/gm)].map((match) => match[1]);
    expect(audit.historical.map((row) => row.id)).toEqual(expected);
    const early = audit.early
      .filter((row) => row.status !== 'excluded')
      .map((row) => row.id)
      .sort();
    // The first 87 accepted IDs predate the CSV. Its companion audit restores their frozen set.
    expect(createHash('sha256').update(early.join('\n')).digest('hex')).toBe(
      '6cd143da54baa852c84313fce5aa9d2511ff36fe3209dd4471566363725fd899'
    );
    expect(
      audit.early
        .filter((row) => row.status === 'excluded')
        .map((row) => row.id)
        .sort()
    ).toEqual(['SRCX-01', 'SRCX-02', 'SRCX-03', 'SRCX-05']);
    const findings = [...audit.historical, ...audit.early, ...audit.additional];
    expect(new Set(findings.map((row) => row.id)).size).toBe(375 + audit.additional.length);
    for (const row of findings) {
      expect(existsSync(row.owner), `${row.id}: ${row.owner}`).toBe(true);
      expect(
        [row.property, row.argument, row.boundary].every((value) => value.trim()),
        row.id
      ).toBe(true);
    }
    const { groups, paths } = audit.productionChanges;
    expect(new Set(paths.map((row) => row.path)).size).toBe(84);
    expect(new Set(paths.map((row) => row.property))).toEqual(new Set(groups.map((group) => group.id)));
    for (const row of paths) expect(existsSync(row.path), row.path).toBe(true);
  });

  it('accounts for every original retained scope', () => {
    expect(checkStateModelReview()).toBe(281);
  });

  it('rejects duplicate scopes, omitted scopes and unsupported keep conclusions', () => {
    const row = {
      id: 'one',
      owner: 'one.ts',
      kind: 'unproven',
      action: 'keep',
      batch: 2,
      invariant: '',
      consumer: '',
      cannotDerive: '',
      tests: [],
      evidenceGap: ''
    };
    const issues = stateModelReviewIssues(
      [row, row],
      [
        { id: 'one', owner: 'one.ts' },
        { id: 'two', owner: 'two.ts' }
      ]
    );
    expect(issues).toContain('one: duplicate or outside baseline');
    expect(issues).toContain('two: missing review');
    expect(issues).toContain('one: missing consumer');
    expect(issues).toContain('one: missing evidence gap');
    expect(issues).toContain('one: unproven must stay open');
    expect(
      stateModelReviewIssues(
        [{ ...row, action: 'investigate', tests: ['one.test.ts'] }],
        [{ id: 'one', owner: 'one.ts' }]
      )
    ).toContain('one: unproven needs a specific gap');
  });

  it('keeps unimplemented reviews open and allows later acceptance of an earlier implementation', () => {
    for (const [kind, action] of [
      ['explicit', 'keep'],
      ['unproven', 'investigate']
    ]) {
      expect(
        stateModelReviewIssues(
          [{ ...reviewed, kind, action, evidenceGap: 'Device cancellation is unverified.', implementation: undefined }],
          expected
        )
      ).toEqual([]);
    }
    expect(
      stateModelReviewIssues(
        [{ ...reviewed, implementation: { ...reviewed.implementation, batch: 'B01', reviewedIn: 'B03' } }],
        expected
      )
    ).toEqual([]);
    expect(
      stateModelReviewIssues(
        [
          {
            ...reviewed,
            kind: 'explicit',
            action: 'keep',
            implementation: { ...reviewed.implementation, outcome: 'keep', residualControlAuthority: undefined }
          }
        ],
        expected
      )
    ).toEqual([]);
  });

  it.each([
    [undefined, 'missing implementation'],
    [null, 'invalid implementation'],
    [{ ...reviewed.implementation, outcome: 'finished' }, 'invalid implementation outcome'],
    [{ ...reviewed.implementation, outcome: 'keep' }, 'implementation outcome differs from action'],
    [{ ...reviewed.implementation, batch: 'B11' }, 'invalid implementation batch'],
    [{ ...reviewed.implementation, delivered: '' }, 'missing implementation delivered'],
    [
      { ...reviewed.implementation, residualControlAuthority: ['caller still owns cancellation'] },
      'whole has residual control'
    ],
    [{ ...reviewed.implementation, outcome: 'partial' }, 'partial needs residual control'],
    [{ ...reviewed.implementation, residualControlAuthority: [''] }, 'invalid residual control references']
  ])('rejects inconsistent implementation credit %#', (implementation, message) => {
    expect(stateModelReviewIssues([{ ...reviewed, implementation }], expected)).toContain(`one: ${message}`);
  });

  it('rejects broken evidence paths and validation anchors', () => {
    expect(stateModelReviewIssues([{ ...reviewed, tests: ['tests/missing-state-model.test.ts'] }], expected)).toContain(
      'one: missing test file tests/missing-state-model.test.ts'
    );
    expect(
      stateModelReviewIssues(
        [{ ...reviewed, implementation: { ...reviewed.implementation, primaryTests: ['tests'] } }],
        expected
      )
    ).toContain('one: missing test file tests');
    for (const validation of ['docs/missing-state-model.md#b03', 'docs/state-model-refactor.md#b11']) {
      expect(
        stateModelReviewIssues([{ ...reviewed, implementation: { ...reviewed.implementation, validation } }], expected)
      ).toContain(`one: invalid validation reference ${validation}`);
    }
  });
});
