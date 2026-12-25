/** One value saved in Campaign/Automation variableMappings. */
export interface TemplateValueMapping {
  source?: string;
  customValue?: string;
  fallback?: string;
}

/**
 * Values a template needs besides its body placeholders. They are saved next to the body ones in
 * variableMappings under these keys: `header_text`, `header_media` and `button_<index>`.
 */
export type TemplateExtraKey = 'header_text' | 'header_media' | `button_${number}`;

export interface SendableTemplate {
  category?: string | null;
  header?: unknown;
  buttons?: unknown;
}

export type TemplateSendResult =
  | { ok: true; components: unknown[] | undefined }
  | { ok: false; errorReason: string };

const MEDIA_HEADERS: Record<string, 'image' | 'video' | 'document'> = {
  IMAGE: 'image',
  VIDEO: 'video',
  DOCUMENT: 'document',
};

const hasPlaceholder = (text: unknown): boolean =>
  typeof text === 'string' && /\{\{\s*[^{}]+\s*\}\}/.test(text);

export function getBodyPlaceholderKeys(body: string | null | undefined): string[] {
  return Array.from(
    new Set((body?.match(/\{\{(\d+)\}\}/g) ?? []).map((m) => m.replace(/\D/g, '')))
  ).sort((a, b) => Number(a) - Number(b));
}

export function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Builds the `components` Meta expects when sending a template. Meta rejects the message when a
 * header or button value is missing, so that is reported here instead of being sent.
 */
export function buildTemplateSendComponents(params: {
  template: SendableTemplate;
  bodyParameters: string[];
  resolveExtra: (key: TemplateExtraKey) => string | undefined;
}): TemplateSendResult {
  const { template, bodyParameters } = params;
  const valueOf = (key: TemplateExtraKey) => params.resolveExtra(key)?.trim() ?? '';
  const components: unknown[] = [];

  const header =
    template.header && typeof template.header === 'object'
      ? (template.header as { format?: unknown; type?: unknown; text?: unknown })
      : null;
  if (header) {
    // The UI stores { type: 'TEXT' }, Meta sync stores { format: 'TEXT' }
    const format = String(header.format ?? header.type ?? 'TEXT').toUpperCase();
    const mediaType = MEDIA_HEADERS[format];
    if (mediaType) {
      const link = valueOf('header_media');
      if (!link) return { ok: false, errorReason: `Missing ${mediaType} link for the template header` };
      if (!isHttpsUrl(link)) {
        return { ok: false, errorReason: `Template header ${mediaType} link must start with https://` };
      }
      components.push({
        type: 'header',
        parameters: [{ type: mediaType, [mediaType]: { link } }],
      });
    } else if (format === 'TEXT') {
      if (hasPlaceholder(header.text)) {
        const text = valueOf('header_text');
        if (!text) return { ok: false, errorReason: 'Missing value for the template header variable' };
        components.push({ type: 'header', parameters: [{ type: 'text', text }] });
      }
    } else {
      return { ok: false, errorReason: `Templates with a ${format.toLowerCase()} header are not supported` };
    }
  }

  if (bodyParameters.length > 0) {
    components.push({
      type: 'body',
      parameters: bodyParameters.map((text) => ({ type: 'text', text })),
    });
  }

  const buttons = Array.isArray(template.buttons)
    ? (template.buttons as Array<{ type?: unknown; url?: unknown; text?: unknown } | null>)
    : [];
  for (const [index, button] of buttons.entries()) {
    const type = String(button?.type ?? '').toUpperCase();
    const isDynamicUrl = type === 'URL' && hasPlaceholder(button?.url);
    if (!isDynamicUrl && type !== 'COPY_CODE') continue;

    // The button of an authentication template carries the same code as its body
    const value =
      valueOf(`button_${index}`) ||
      (String(template.category ?? '').toUpperCase() === 'AUTHENTICATION'
        ? (bodyParameters[0] ?? '')
        : '');
    if (!value) {
      return {
        ok: false,
        errorReason: `Missing value for template button "${String(button?.text ?? index + 1).slice(0, 60)}"`,
      };
    }
    components.push(
      isDynamicUrl
        ? {
            type: 'button',
            sub_type: 'url',
            index: String(index),
            parameters: [{ type: 'text', text: value }],
          }
        : {
            type: 'button',
            sub_type: 'copy_code',
            index: String(index),
            parameters: [{ type: 'coupon_code', coupon_code: value }],
          }
    );
  }

  return { ok: true, components: components.length > 0 ? components : undefined };
}
