import { isDeepStrictEqual } from 'node:util';
import { BadRequestError } from '../../common/errors/AppError';
import type { MetaTemplateSummary } from '../../common/services/metaGraphClient';

/** Display labels older versions of the UI stored instead of Meta locale codes. */
const LANGUAGE_LABEL_TO_CODE: Record<string, string> = {
  'english (us)': 'en_US',
  'english (uk)': 'en_GB',
  english: 'en',
  spanish: 'es',
  hindi: 'hi',
  arabic: 'ar',
  french: 'fr',
  german: 'de',
};

export function normalizeTemplateLanguage(language: string): string {
  const trimmed = language.trim();
  return LANGUAGE_LABEL_TO_CODE[trimmed.toLowerCase()] ?? trimmed;
}

export interface TemplateContent {
  category: string;
  header: unknown;
  body: string;
  footer: string | null;
  variables: unknown;
  buttons: unknown;
}

interface NormalizedHeader {
  format: string;
  text: string;
}

function normalizeHeader(header: unknown): NormalizedHeader | null {
  if (!header || typeof header !== 'object') return null;
  // The UI stores { type: 'TEXT' }, Meta sync stores { format: 'TEXT' }
  const raw = header as { type?: unknown; format?: unknown; text?: unknown };
  const format = String(raw.format ?? raw.type ?? 'TEXT').toUpperCase();
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (format === 'TEXT' && !text) return null;
  return { format, text };
}

function normalizeButtons(buttons: unknown): Array<Record<string, unknown>> {
  return Array.isArray(buttons) ? (buttons as Array<Record<string, unknown>>) : [];
}

function sampleValues(variables: unknown): string[] {
  if (!Array.isArray(variables)) return [];
  return variables.map((v) => {
    if (typeof v === 'string') return v;
    const sample = (v as { sample?: unknown } | null)?.sample;
    return typeof sample === 'string' ? sample : '';
  });
}

/** Returns how many {{n}} placeholders the text has; Meta requires 1..n without gaps. */
function countPlaceholders(text: string, label: string): number {
  const tokens = [...text.matchAll(/\{\{\s*([^{}]*?)\s*\}\}/g)].map((m) => m[1] ?? '');
  if (tokens.some((t) => !/^\d+$/.test(t))) {
    throw new BadRequestError(`${label} variables must be numbered, like {{1}} and {{2}}`);
  }
  const keys = [...new Set(tokens.map(Number))].sort((a, b) => a - b);
  if (keys.some((key, idx) => key !== idx + 1)) {
    throw new BadRequestError(`${label} variables must be in order without gaps: {{1}}, {{2}}, {{3}}`);
  }
  return keys.length;
}

export function buildMetaTemplateComponents(tpl: TemplateContent): unknown[] {
  const samples = sampleValues(tpl.variables);
  const sampleAt = (idx: number) => samples[idx]?.trim() || `Sample ${idx + 1}`;
  const components: unknown[] = [];

  const header = normalizeHeader(tpl.header);
  if (header) {
    if (header.format !== 'TEXT') {
      throw new BadRequestError(
        'Templates with an image, video, document or location header can only be changed in WhatsApp Manager'
      );
    }
    const headerVars = countPlaceholders(header.text, 'Header');
    if (headerVars > 1) {
      throw new BadRequestError('Template header can contain only one variable');
    }
    components.push({
      type: 'HEADER',
      format: 'TEXT',
      text: header.text,
      ...(headerVars === 1 ? { example: { header_text: [sampleAt(0)] } } : {}),
    });
  }

  const bodyVars = countPlaceholders(tpl.body, 'Body');
  components.push({
    type: 'BODY',
    text: tpl.body,
    ...(bodyVars > 0
      ? { example: { body_text: [Array.from({ length: bodyVars }, (_, i) => sampleAt(i))] } }
      : {}),
  });

  if (tpl.footer?.trim()) {
    components.push({ type: 'FOOTER', text: tpl.footer.trim() });
  }

  const buttons = normalizeButtons(tpl.buttons);
  if (buttons.length > 0) {
    components.push({ type: 'BUTTONS', buttons });
  }
  return components;
}

export function hasTemplateContentChanged(before: TemplateContent, after: TemplateContent): boolean {
  if (before.category !== after.category) return true;
  if (before.body !== after.body) return true;
  if ((before.footer ?? '').trim() !== (after.footer ?? '').trim()) return true;
  if (!isDeepStrictEqual(normalizeHeader(before.header), normalizeHeader(after.header))) return true;
  if (!isDeepStrictEqual(normalizeButtons(before.buttons), normalizeButtons(after.buttons))) return true;
  // Templates synced before samples were stored have none: that alone is not an edit
  return (
    Array.isArray(before.variables) &&
    !isDeepStrictEqual(sampleValues(before.variables), sampleValues(after.variables))
  );
}

/** Body sample values Meta returns with a template, in {{1}}, {{2}} order. */
export function extractBodySamples(remote: MetaTemplateSummary): string[] | undefined {
  const body = remote.components?.find((c) => c.type?.toUpperCase() === 'BODY');
  const row = body?.example?.body_text?.[0];
  if (!Array.isArray(row) || row.length === 0) return undefined;
  return row.map((v) => String(v).slice(0, 255));
}

const EDITABLE_STATUSES = ['APPROVED', 'REJECTED', 'PAUSED'];
const EDITABLE_COMPONENTS = ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'];

/**
 * Meta replaces all components on edit, so anything this CRM does not store would be lost.
 * Refuse those templates instead of silently stripping them.
 */
export function assertRemoteTemplateEditable(remote: MetaTemplateSummary, nextCategory: string): void {
  const status = (remote.status || '').toUpperCase();
  if (!EDITABLE_STATUSES.includes(status)) {
    throw new BadRequestError(
      `Meta does not allow editing this template while its status is ${status || 'unknown'}. Try again after the review is complete.`
    );
  }
  if (status === 'APPROVED' && remote.category?.toUpperCase() !== nextCategory.toUpperCase()) {
    throw new BadRequestError(
      'Meta does not allow changing the category of an approved template. Create a new template instead.'
    );
  }
  const unsupported = (remote.components ?? []).some((c) => {
    const type = c.type?.toUpperCase();
    if (!EDITABLE_COMPONENTS.includes(type)) return true;
    return type === 'HEADER' && (c.format ?? 'TEXT').toUpperCase() !== 'TEXT';
  });
  if (unsupported || remote.category?.toUpperCase() === 'AUTHENTICATION') {
    throw new BadRequestError(
      'This template uses media, carousel or authentication content that can only be changed in WhatsApp Manager'
    );
  }
}
