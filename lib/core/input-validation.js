import {
  ValidationError,
  assertEnum,
  assertRecordId,
  assertText,
  assertTextArray,
} from './validation.js';

export const RESEARCH_DOMAINS = Object.freeze([
  'mechanical-vibration',
  'ndt-ai',
  'digital-life',
  'engineering-ai',
  'interdisciplinary',
  'other',
]);
export const ANALOGY_SOURCE_DOMAINS = Object.freeze([
  'mechanical-vibration',
  'ndt-ai',
  'digital-life',
  'other',
]);
export const ANALOGY_TARGET_DOMAINS = Object.freeze([
  'mechanical-vibration',
  'ndt-ai',
  'digital-life',
  'other',
  'cross-domain',
]);
export const LAB_OUTCOMES = Object.freeze(['success', 'negative', 'inconclusive', 'emergent']);
export const HYPOTHESIS_STATUSES = Object.freeze(['proposed', 'testing', 'supported', 'refuted', 'pivoted']);
export const LAB_COLLECTIONS = Object.freeze(['all', 'experiments', 'audits', 'hypotheses', 'analogies', 'goals']);
export const SPLIT_STRATEGIES = Object.freeze(['group-by-subject', 'group-by-device', 'time-based', 'random-window', 'random-iid', 'unknown']);
export const CODE_AVAILABILITY = Object.freeze(['verified', 'available', 'mismatch', 'none', 'unknown']);
export const GOAL_ACTIONS = Object.freeze(['get', 'list', 'checkpoint', 'complete', 'pause', 'resume', 'cancel']);

function assertOptionalText(value, field, options) {
  if (value === undefined || value === null) return undefined;
  return assertText(value, field, { min: 0, ...options });
}

function assertOptionalEnum(value, field, allowed) {
  if (value === undefined || value === null || value === '') return undefined;
  return assertEnum(value, field, allowed);
}

function assertOptionalNullableBoolean(value, field) {
  if (value === undefined || value === null || typeof value === 'boolean') return;
  throw new ValidationError(field, 'must be a boolean or null');
}

function assertOptionalRecordId(value, field) {
  if (value === undefined || value === null || value === '') return undefined;
  return assertRecordId(value, field);
}

function assertOptionalTextArray(value, field, options) {
  if (value === undefined || value === null) return [];
  return assertTextArray(value, field, options);
}

function assertRecordIdArray(value, field, maxItems) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError(field, 'must be an array of record IDs');
  }
  if (value.length > maxItems) {
    throw new ValidationError(field, `must contain at most ${maxItems} items`);
  }
  return Array.from(value, (item, index) => assertRecordId(item, `${field}[${index}]`));
}

export const PROJECT_VIEWS = Object.freeze(['overview', 'briefing']);
export const PROJECT_NEXT_ACTIONS = Object.freeze(['list', 'select', 'complete']);
const PROJECT_MILESTONE_STATUSES = Object.freeze(['pending', 'active', 'done', 'blocked']);

export function validateProjectInitInput(input = {}) {
  assertText(input.title, 'title', { max: 200 });
  assertText(input.objective, 'objective', { max: 5000 });
  assertOptionalTextArray(input.tags, 'tags', { maxItems: 50, maxItemLength: 100 });
  if (input.milestones !== undefined && input.milestones !== null) {
    if (!Array.isArray(input.milestones)) throw new ValidationError('milestones', 'must be an array');
    if (input.milestones.length > 100) throw new ValidationError('milestones', 'must contain at most 100 items');
    input.milestones.forEach((item, index) => {
      const field = `milestones[${index}]`;
      if (typeof item === 'string') {
        assertText(item, `${field}.title`, { max: 500 });
        return;
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new ValidationError(field, 'must be an object or string');
      }
      assertOptionalRecordId(item.id, `${field}.id`);
      assertText(item.title, `${field}.title`, { max: 500 });
      if (item.status !== undefined) assertEnum(item.status, `${field}.status`, PROJECT_MILESTONE_STATUSES);
      if (item.goalId !== undefined) assertOptionalRecordId(item.goalId, `${field}.goalId`);
    });
  }
}

export function validateProjectListInput(input = {}) {
  if (input.limit !== undefined && input.limit !== null
    && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100)) {
    throw new ValidationError('limit', 'must be an integer between 1 and 100');
  }
}

export function validateProjectOpenInput(input = {}) {
  assertRecordId(input.projectId, 'projectId');
}

export function validateProjectStatusInput(input = {}) {
  assertEnum(input.view ?? 'overview', 'view', PROJECT_VIEWS);
}

export function validateProjectNextInput(input = {}) {
  const action = assertEnum(input.action, 'action', PROJECT_NEXT_ACTIONS);
  if (action === 'list') {
    if (input.actionId !== undefined && input.actionId !== null && input.actionId !== '') {
      throw new ValidationError('actionId', 'is only allowed for select or complete');
    }
    return;
  }
  assertRecordId(input.actionId, 'actionId');
}

export function validateProjectResumeInput(input = {}) {
  // 保留显式空对象契约，未来增加恢复选项时仍从此入口校验。
  if (Object.keys(input).length > 0) {
    throw new ValidationError('input', 'does not accept additional fields');
  }
}

export function validateGoalStartInput(input = {}) {
  assertText(input.title, 'title', { max: 200 });
  assertText(input.objective, 'objective', { max: 5000 });
  assertOptionalText(input.deliverablePath, 'deliverablePath', { max: 4096 });
  assertOptionalEnum(input.domain, 'domain', RESEARCH_DOMAINS);
  assertOptionalTextArray(input.checklist, 'checklist', { maxItems: 100, maxItemLength: 500 });
}

export function validateGoalReviewInput(input = {}) {
  assertOptionalRecordId(input.goalId, 'goalId');
  assertOptionalText(input.deliverableVersion, 'deliverableVersion', { max: 100 });
  assertText(input.summary, 'summary', { max: 5000 });
  assertOptionalTextArray(input.criticalFlaws, 'criticalFlaws', { maxItems: 100, maxItemLength: 1000 });
  assertOptionalTextArray(input.requiredFixes, 'requiredFixes', { maxItems: 100, maxItemLength: 1000 });
  assertOptionalTextArray(input.strengths, 'strengths', { maxItems: 100, maxItemLength: 1000 });
}

export function validateGoalStatusInput(input = {}) {
  assertEnum(input.action ?? 'get', 'action', GOAL_ACTIONS);
  assertOptionalRecordId(input.goalId, 'goalId');
  assertOptionalText(input.checkpointNote, 'checkpointNote', { max: 5000 });
  assertOptionalTextArray(input.completedChecklistItems, 'completedChecklistItems', {
    maxItems: 100,
    maxItemLength: 500,
  });
}

export function validateGoalUsageInput(input = {}) {
  assertOptionalRecordId(input.goalId, 'goalId');
  assertOptionalText(input.note, 'note', { max: 1000 });
}

export function validateAuditPaperInput(input = {}) {
  assertText(input.title, 'title', { max: 300 });
  assertOptionalText(input.authorsOrVenue, 'authorsOrVenue', { max: 500 });
  assertOptionalEnum(input.domain, 'domain', RESEARCH_DOMAINS);
  assertOptionalText(input.physicalConditions, 'physicalConditions', { max: 5000 });
  assertOptionalText(input.claimedMetrics, 'claimedMetrics', { max: 2000 });
  assertOptionalText(input.notes, 'notes', { max: 10000 });
  assertOptionalEnum(input.splitStrategy, 'splitStrategy', SPLIT_STRATEGIES);
  assertOptionalEnum(input.codeAvailability, 'codeAvailability', CODE_AVAILABILITY);
  assertOptionalNullableBoolean(input.crossConditionTested, 'crossConditionTested');
  assertOptionalNullableBoolean(input.statisticalTestPresent, 'statisticalTestPresent');
  assertOptionalRecordId(input.hypothesisId, 'hypothesisId');
  assertOptionalTextArray(input.customRedFlags, 'customRedFlags', { maxItems: 50, maxItemLength: 1000 });

  if (input.evidence === undefined || input.evidence === null) return;
  if (!Array.isArray(input.evidence)) {
    throw new ValidationError('evidence', 'must be an array');
  }
  if (input.evidence.length > 50) {
    throw new ValidationError('evidence', 'must contain at most 50 items');
  }
  input.evidence.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ValidationError(`evidence[${index}]`, 'must be an object');
    }
    assertText(item.claim, `evidence[${index}].claim`, { max: 2000 });
    assertText(item.source, `evidence[${index}].source`, { max: 500 });
    assertText(item.locator, `evidence[${index}].locator`, { max: 500 });
    assertText(item.quote, `evidence[${index}].quote`, { max: 5000 });
    assertEnum(item.confidence, `evidence[${index}].confidence`, ['low', 'medium', 'high']);
  });
}

export function validateCrossAnalogyInput(input = {}) {
  assertEnum(input.sourceDomain, 'sourceDomain', ANALOGY_SOURCE_DOMAINS);
  assertOptionalEnum(input.targetDomain, 'targetDomain', ANALOGY_TARGET_DOMAINS);
  assertText(input.problemStatement, 'problemStatement', { max: 5000 });
  assertOptionalText(input.mathAbstraction, 'mathAbstraction', { max: 2000 });
  assertOptionalText(input.customHypothesis, 'customHypothesis', { max: 5000 });
}

export function validateLabLogInput(input = {}) {
  assertText(input.title, 'title', { max: 300 });
  assertOptionalEnum(input.domain, 'domain', RESEARCH_DOMAINS);
  assertEnum(input.outcome ?? 'inconclusive', 'outcome', LAB_OUTCOMES);
  assertOptionalRecordId(input.hypothesisId, 'hypothesisId');
  assertOptionalText(input.conditions, 'conditions', { max: 10000 });
  assertOptionalText(input.hyperparameters, 'hyperparameters', { max: 10000 });
  assertOptionalText(input.metrics, 'metrics', { max: 10000 });
  assertOptionalText(input.lessonLearned, 'lessonLearned', { max: 10000 });
  assertOptionalTextArray(input.artifactPaths, 'artifactPaths', { maxItems: 100, maxItemLength: 4096 });
}

export function validateLabQueryInput(input = {}) {
  assertOptionalText(input.query, 'query', { max: 1000 });
  assertOptionalEnum(input.collection, 'collection', LAB_COLLECTIONS);
  assertOptionalEnum(input.domain, 'domain', RESEARCH_DOMAINS);
  assertOptionalEnum(input.outcome, 'outcome', LAB_OUTCOMES);
  if (input.limit !== undefined && input.limit !== null) {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50) {
      throw new ValidationError('limit', 'must be an integer between 1 and 50');
    }
  }
}

export function validateHypothesisUpsertInput(input = {}) {
  assertOptionalRecordId(input.hypothesisId, 'hypothesisId');
  assertText(input.title, 'title', { max: 1000 });
  assertOptionalEnum(input.domain, 'domain', RESEARCH_DOMAINS);
  assertOptionalEnum(input.status, 'status', HYPOTHESIS_STATUSES);
  assertOptionalText(input.evidenceNote, 'evidenceNote', { max: 5000 });
  assertRecordIdArray(input.linkedAuditIds, 'linkedAuditIds', 100);
  assertRecordIdArray(input.linkedExperimentIds, 'linkedExperimentIds', 100);
}
