/**
 * Per-step attachment payload resolution for Flow DAG execution.
 *
 * Preserves multimodal `image` and `file` parts from Flow input fields into the
 * relevant DAG nodes while recomputing `hasImages` strictly from the parts
 * actually attached to each step's prompt, avoiding unnecessary vision routing
 * or redundant multi-hop image payload duplication.
 */

import type { FlowEdge, FlowGraphStep } from '../../shared/flow-graph';
import type { Data, PreparedRun, PromptPart } from '../../shared/host';
import type { Attachments } from './attachments';

export interface FlowResolvedFieldAttachments {
  fieldName: string;
  fieldType: 'file' | 'image';
  attachmentIds: string[];
  parts: PromptPart[];
  hasImages: boolean;
  textSummary: string;
}

export interface FlowPreparedAttachments {
  /** All resolved attachment parts across flow input fields, preserving declaration order. */
  allParts: PromptPart[];
  /** Combined model-readable attachment summary (names, annotations, inline excerpts, read-only paths). */
  textSummary: string;
  /** True iff `allParts` contains at least one `type === 'image'` part. */
  hasImages: boolean;
  /** Per-field breakdown so downstream nodes referencing `{{fieldName}}` receive targeted attachments. */
  byField: Record<string, FlowResolvedFieldAttachments>;
}

export interface StepAttachmentPayload {
  parts: PromptPart[];
  textSummary: string;
  hasImages: boolean;
}

const TEMPLATE_FIELD_REF_RE = /\{\{\s*(?:input\.)?([A-Za-z_][A-Za-z0-9_]{0,39})\s*\}\}/g;

function partKey(part: PromptPart): string {
  if (part.type === 'image' || part.type === 'file') {
    return `${part.type}:${part.attachmentId || part.path}`;
  }
  return `text:${part.text}`;
}

function dedupeParts(parts: readonly PromptPart[]): PromptPart[] {
  const seen = new Set<string>();
  const out: PromptPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') continue;
    const key = partKey(part);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out;
}

function getFieldAttachmentEntry(
  byField: Readonly<Record<string, FlowResolvedFieldAttachments>>,
  fieldName: string,
): FlowResolvedFieldAttachments | undefined {
  return Object.hasOwn(byField, fieldName) ? byField[fieldName] : undefined;
}

function formatPartFallbackLine(part: PromptPart, includePath: boolean): string | null {
  if (part.type === 'image') {
    return `- [Image] ${part.name} (${part.mimeType})`;
  }
  if (part.type === 'file') {
    if (part.inlineExcerpt) {
      return `- [File: ${part.name}]\n\`\`\`\n${part.inlineExcerpt}\n\`\`\``;
    }
    return includePath
      ? `- [File] ${part.name} (${part.mimeType}, read-only path: ${part.path})`
      : `- [File] ${part.name} (${part.mimeType})`;
  }
  return null;
}

/**
 * Extracts normalized template field names referenced as `{{field}}` or `{{input.field}}`.
 */
export function extractReferencedTemplateFields(text: string | undefined): Set<string> {
  const refs = new Set<string>();
  if (!text || !text.includes('{{')) return refs;
  TEMPLATE_FIELD_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null = TEMPLATE_FIELD_REF_RE.exec(text);
  while (match !== null) {
    if (match[1]) refs.add(match[1]);
    match = TEMPLATE_FIELD_REF_RE.exec(text);
  }
  return refs;
}

/**
 * Combines per-field resolved attachment text summaries into a single unified
 * `Attached files:\n...` block without duplicate headers.
 */
export function joinAttachmentSummaries(summaries: readonly string[]): string {
  const lines: string[] = [];
  for (const raw of summaries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const body = trimmed.startsWith('Attached files:\n') ? trimmed.slice('Attached files:\n'.length) : trimmed;
    if (body.trim()) lines.push(body);
  }
  return lines.length > 0 ? `Attached files:\n${lines.join('\n')}` : '';
}

/**
 * Resolves all `file` / `image` input fields on a Flow run into both global
 * prompt attachments (preserving `single_turn` behavior) and per-field
 * structured metadata for targeted DAG step propagation.
 */
export function resolveFlowInputAttachments(params: {
  flowId: string;
  inputFields: ReadonlyArray<{ name: string; type: string }>;
  input: Data;
  attachments?: Attachments;
}): {
  parts: PromptPart[];
  hasImages: boolean;
  textSummary: string;
  flowAttachments?: FlowPreparedAttachments;
  runReadFilePaths: string[];
} {
  const { flowId, inputFields, input, attachments } = params;
  const attachmentIds: string[] = [];
  const seenAttachmentIds = new Set<string>();
  const attachmentFields: Array<{ name: string; type: 'file' | 'image'; ids: string[] }> = [];

  for (const field of inputFields) {
    const val = input[field.name];
    if (val === undefined) continue;
    if (field.type === 'file' || field.type === 'image') {
      const rawFieldIds =
        typeof val === 'string'
          ? [val]
          : Array.isArray(val)
            ? val.filter((item): item is string => typeof item === 'string')
            : [];
      const fieldIds = [...new Set(rawFieldIds)];
      if (fieldIds.length > 0) {
        for (const id of fieldIds) {
          if (!seenAttachmentIds.has(id)) {
            seenAttachmentIds.add(id);
            attachmentIds.push(id);
          }
        }
        attachmentFields.push({ name: field.name, type: field.type, ids: fieldIds });
      }
    }
  }

  const byField: Record<string, FlowResolvedFieldAttachments> = {};
  const rawParts: PromptPart[] = [];
  const fieldSummaries: string[] = [];
  const summarizedIds = new Set<string>();

  if (attachmentFields.length && attachments) {
    for (const fieldEntry of attachmentFields) {
      const resolvedField = attachments.resolveForPrompt({ kind: 'flow', id: flowId }, fieldEntry.ids);
      byField[fieldEntry.name] = {
        fieldName: fieldEntry.name,
        fieldType: fieldEntry.type,
        attachmentIds: fieldEntry.ids,
        parts: resolvedField.parts,
        hasImages: resolvedField.hasImages,
        textSummary: resolvedField.textSummary,
      };
      rawParts.push(...resolvedField.parts);
      const freshIds = fieldEntry.ids.filter((id) => !summarizedIds.has(id));
      if (freshIds.length > 0) {
        for (const id of freshIds) summarizedIds.add(id);
        const summaryForRun =
          freshIds.length === fieldEntry.ids.length
            ? resolvedField.textSummary
            : attachments.resolveForPrompt({ kind: 'flow', id: flowId }, freshIds).textSummary;
        if (summaryForRun) fieldSummaries.push(summaryForRun);
      }
    }
  }

  const parts = dedupeParts(rawParts);
  const hasImages = parts.some((p) => p.type === 'image');
  const textSummary = joinAttachmentSummaries(fieldSummaries);
  const flowAttachments: FlowPreparedAttachments | undefined =
    parts.length > 0 || textSummary ? { allParts: parts, textSummary, hasImages, byField } : undefined;
  const runReadFilePaths =
    attachmentIds.length && attachments
      ? attachments.resolveFilePaths({ kind: 'flow', id: flowId }, attachmentIds)
      : [];

  return { parts, hasImages, textSummary, flowAttachments, runReadFilePaths };
}

/**
 * Reads structured `flowAttachments` from `prepared.metadata`, or gracefully
 * falls back to extracting non-text `image`/`file` parts from `prepared.messages`
 * for callers or tests that construct `PreparedRun` directly.
 */
export function extractFallbackAttachmentsFromPrepared(prepared: PreparedRun): FlowPreparedAttachments | undefined {
  const metaAttachments = prepared.metadata?.flowAttachments as FlowPreparedAttachments | undefined;
  if (metaAttachments && typeof metaAttachments === 'object' && Array.isArray(metaAttachments.allParts)) {
    const allParts = dedupeParts(metaAttachments.allParts);
    if (allParts.length === 0 && !metaAttachments.textSummary?.trim()) return undefined;
    return {
      allParts,
      textSummary: typeof metaAttachments.textSummary === 'string' ? metaAttachments.textSummary : '',
      hasImages: allParts.some((p) => p.type === 'image'),
      byField: metaAttachments.byField && typeof metaAttachments.byField === 'object' ? metaAttachments.byField : {},
    };
  }

  const collected: PromptPart[] = [];
  for (const msg of prepared.messages) {
    if (msg.role !== 'user' || !Array.isArray(msg.parts)) continue;
    for (const part of msg.parts) {
      if (part.type === 'image' || part.type === 'file') {
        collected.push(part);
      }
    }
  }
  const allParts = dedupeParts(collected);
  if (allParts.length === 0) return undefined;

  const fallbackLines = allParts
    .map((part) => formatPartFallbackLine(part, true))
    .filter((line): line is string => Boolean(line));
  return {
    allParts,
    textSummary: fallbackLines.length > 0 ? `Attached files:\n${fallbackLines.join('\n')}` : '',
    hasImages: allParts.some((p) => p.type === 'image'),
    byField: {},
  };
}

/**
 * Produces a compact one-line-per-file attachment manifest without expanding large
 * inline excerpts, suitable for lightweight LLM condition evaluation.
 */
export function buildCompactAttachmentManifest(flowAttachments: FlowPreparedAttachments): string {
  const items: string[] = [];
  for (const part of flowAttachments.allParts) {
    if (part.type === 'image') {
      items.push(`${part.name} (image, ${part.mimeType})`);
    } else if (part.type === 'file') {
      items.push(`${part.name} (file, ${part.mimeType})`);
    }
  }
  return items.length > 0 ? `Attached inputs: ${items.join(', ')}` : '';
}

/**
 * Produces a path-sanitized attachment summary for delegated `object_call` steps
 * so host-local file paths are never leaked across entity boundaries.
 */
export function buildSanitizedObjectCallAttachmentSummary(
  flowAttachments: FlowPreparedAttachments,
  selectedFieldNames?: ReadonlySet<string>,
): string {
  let parts: PromptPart[];
  if (selectedFieldNames && selectedFieldNames.size > 0) {
    const targeted: PromptPart[] = [];
    for (const fieldName of selectedFieldNames) {
      const entry = getFieldAttachmentEntry(flowAttachments.byField, fieldName);
      if (entry) targeted.push(...entry.parts);
    }
    parts = dedupeParts(targeted);
  } else {
    parts = flowAttachments.allParts;
  }
  if (parts.length === 0) return '';
  const lines = parts
    .map((part) => formatPartFallbackLine(part, false))
    .filter((line): line is string => Boolean(line));
  return lines.length > 0 ? `Attached flow inputs (summary only):\n${lines.join('\n')}` : '';
}

/**
 * Resolves the exact attachment `parts`, `textSummary`, and `hasImages` flag
 * for a single DAG step execution.
 */
export function resolveStepAttachmentPayload(params: {
  step: FlowGraphStep;
  forwardIncoming: readonly FlowEdge[];
  flowAttachments: FlowPreparedAttachments | undefined;
  isSoloRun: boolean;
  hasCachedUpstreamText?: boolean;
  upstreamTypedKeys?: ReadonlySet<string>;
}): StepAttachmentPayload {
  const { step, forwardIncoming, flowAttachments, isSoloRun, hasCachedUpstreamText, upstreamTypedKeys } = params;
  if (!flowAttachments || (flowAttachments.allParts.length === 0 && !flowAttachments.textSummary)) {
    return { parts: [], textSummary: '', hasImages: false };
  }

  const isEntryNode = forwardIncoming.length === 0 || (isSoloRun && !hasCachedUpstreamText);

  if (step.kind === 'condition') {
    const refs = new Set<string>([
      ...extractReferencedTemplateFields(step.conditionExpr),
      ...extractReferencedTemplateFields(step.instruction),
    ]);
    const targeted: PromptPart[] = [];
    for (const fieldName of refs) {
      // Skip binary attachment injection when an upstream step already produced a typed field of the same name.
      if (upstreamTypedKeys?.has(fieldName)) continue;
      const entry = getFieldAttachmentEntry(flowAttachments.byField, fieldName);
      if (entry) targeted.push(...entry.parts);
    }
    const parts = dedupeParts(targeted);
    return {
      parts,
      textSummary: buildCompactAttachmentManifest(flowAttachments),
      hasImages: parts.some((p) => p.type === 'image'),
    };
  }

  if (step.kind === 'object_call') {
    const refs = extractReferencedTemplateFields(step.instruction);
    const referencedAttachmentFields = new Set<string>();
    for (const fieldName of refs) {
      if (getFieldAttachmentEntry(flowAttachments.byField, fieldName)) {
        referencedAttachmentFields.add(fieldName);
      }
    }
    if (isEntryNode) {
      return {
        parts: [],
        textSummary: buildSanitizedObjectCallAttachmentSummary(flowAttachments),
        hasImages: false,
      };
    }
    if (referencedAttachmentFields.size > 0) {
      return {
        parts: [],
        textSummary: buildSanitizedObjectCallAttachmentSummary(flowAttachments, referencedAttachmentFields),
        hasImages: false,
      };
    }
    return { parts: [], textSummary: '', hasImages: false };
  }

  if (step.kind === 'instruction' || step.kind === 'tool') {
    if (isEntryNode) {
      const parts = dedupeParts(flowAttachments.allParts);
      return {
        parts,
        textSummary: flowAttachments.textSummary,
        hasImages: parts.some((p) => p.type === 'image'),
      };
    }
    const refs = extractReferencedTemplateFields(step.instruction);
    const targeted: PromptPart[] = [];
    for (const fieldName of refs) {
      // Skip binary attachment injection when an upstream step already produced a typed field of the same name.
      if (upstreamTypedKeys?.has(fieldName)) continue;
      const entry = getFieldAttachmentEntry(flowAttachments.byField, fieldName);
      if (entry) targeted.push(...entry.parts);
    }
    const parts = dedupeParts(targeted);
    return {
      parts,
      textSummary: flowAttachments.textSummary,
      hasImages: parts.some((p) => p.type === 'image'),
    };
  }

  return { parts: [], textSummary: '', hasImages: false };
}
