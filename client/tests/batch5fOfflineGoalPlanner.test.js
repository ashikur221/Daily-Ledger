import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, '../src');
const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');

/**
 * Roadmap Phase 5F — Offline Goal Planner Fix.
 *
 * Confirmed gap: the offline fallback in handleEvaluateGoal set field names
 * that did not match what the Goal Planner result JSX consumed:
 *   - `remainingAmount`      → JSX reads `remainingTarget`     → blank
 *   - `monthlySavingsRequired` → JSX reads `requiredMonthlySavings` → blank
 *   - `projectedCompletionDate` → JSX reads `estimatedCompletionDate` → blank
 *   - `isFeasible: true`     → JSX reads `feasibility` string + .includes() → crash
 *   - missing `advice`       → JSX reads `goalResult.advice`   → crash / blank
 *   - missing `emergencyBufferPreserved` → JSX reads it        → blank
 *
 * Fix: align offline fallback field names to match the JSX.
 */

test('offline fallback sets feasibility (string), not isFeasible (boolean)', () => {
  const src = read('pages/AiPage.jsx');
  // Must NOT set isFeasible
  assert.doesNotMatch(src, /isFeasible:\s*true/, 'isFeasible must be removed from offline fallback');
  // Must set feasibility as a string
  assert.match(src, /feasibility:\s*[^,\n]+['"]Comfortable['"]/, 'offline fallback must set feasibility string');
});

test('offline fallback uses remainingTarget (not remainingAmount)', () => {
  const src = read('pages/AiPage.jsx');
  assert.doesNotMatch(src, /remainingAmount:/, 'remainingAmount must not appear in the offline fallback');
  assert.match(src, /remainingTarget:/, 'offline fallback must set remainingTarget');
});

test('offline fallback uses requiredMonthlySavings (not monthlySavingsRequired)', () => {
  const src = read('pages/AiPage.jsx');
  assert.doesNotMatch(src, /monthlySavingsRequired:/, 'monthlySavingsRequired must not appear in offline fallback');
  assert.match(src, /requiredMonthlySavings:/, 'offline fallback must set requiredMonthlySavings');
});

test('offline fallback uses estimatedCompletionDate (not projectedCompletionDate)', () => {
  const src = read('pages/AiPage.jsx');
  assert.doesNotMatch(src, /projectedCompletionDate:/, 'projectedCompletionDate must not appear in offline fallback');
  assert.match(src, /estimatedCompletionDate:/, 'offline fallback must set estimatedCompletionDate');
});

test('offline fallback sets advice and emergencyBufferPreserved (fields read by JSX)', () => {
  const src = read('pages/AiPage.jsx');
  assert.match(src, /advice:\s*['`]/, 'offline fallback must set advice');
  assert.match(src, /emergencyBufferPreserved:/, 'offline fallback must set emergencyBufferPreserved');
});

test('goal result JSX reads feasibility via .includes() — field name alignment is required', () => {
  const src = read('pages/AiPage.jsx');
  assert.match(src, /goalResult\.feasibility\.includes\(/, 'JSX must call goalResult.feasibility.includes() — confirms the field name contract');
  assert.match(src, /goalResult\.remainingTarget/, 'JSX must read remainingTarget');
  assert.match(src, /goalResult\.requiredMonthlySavings/, 'JSX must read requiredMonthlySavings');
  assert.match(src, /goalResult\.estimatedCompletionDate/, 'JSX must read estimatedCompletionDate');
});
