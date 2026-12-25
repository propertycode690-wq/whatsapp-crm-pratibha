import { describe, expect, it } from 'vitest';
import { buildTemplateSendComponents } from '../../src/modules/templates/templateSend';

const build = (
  template: Parameters<typeof buildTemplateSendComponents>[0]['template'],
  extras: Record<string, string> = {},
  bodyParameters: string[] = []
) =>
  buildTemplateSendComponents({ template, bodyParameters, resolveExtra: (key) => extras[key] });

describe('buildTemplateSendComponents', () => {
  it('sends no components for a template without variables', () => {
    expect(build({ header: { format: 'TEXT', text: 'Hello' }, buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }] })).toEqual({
      ok: true,
      components: undefined,
    });
  });

  it.each([
    ['IMAGE', 'image'],
    ['VIDEO', 'video'],
    ['DOCUMENT', 'document'],
  ])('sends the %s header as a link', (format, type) => {
    const link = 'https://cdn.example.com/file';
    expect(build({ header: { format } }, { header_media: link })).toEqual({
      ok: true,
      components: [{ type: 'header', parameters: [{ type, [type]: { link } }] }],
    });
  });

  it('sends header text, body and dynamic buttons with their own index', () => {
    const result = build(
      {
        header: { format: 'TEXT', text: 'Order {{1}}' },
        buttons: [
          { type: 'URL', text: 'Site', url: 'https://example.com' },
          { type: 'URL', text: 'Track', url: 'https://example.com/{{1}}' },
          { type: 'COPY_CODE', text: 'Copy' },
        ],
      },
      { header_text: 'A-1', button_1: 'track-1', button_2: 'SAVE20' },
      ['Asha']
    );
    expect(result).toEqual({
      ok: true,
      components: [
        { type: 'header', parameters: [{ type: 'text', text: 'A-1' }] },
        { type: 'body', parameters: [{ type: 'text', text: 'Asha' }] },
        { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: 'track-1' }] },
        {
          type: 'button',
          sub_type: 'copy_code',
          index: '2',
          parameters: [{ type: 'coupon_code', coupon_code: 'SAVE20' }],
        },
      ],
    });
  });

  it('reuses the body code for an authentication button', () => {
    const result = build(
      { category: 'Authentication', buttons: [{ type: 'URL', url: 'https://wa.me/?code={{1}}' }] },
      {},
      ['4821']
    );
    expect(result).toMatchObject({
      ok: true,
      components: [{ type: 'body' }, { type: 'button', parameters: [{ type: 'text', text: '4821' }] }],
    });
  });

  it('explains what is missing instead of sending', () => {
    expect(build({ header: { format: 'IMAGE' } })).toMatchObject({ ok: false });
    expect(build({ header: { format: 'IMAGE' } }, { header_media: 'http://x.com/a.png' })).toMatchObject({
      ok: false,
      errorReason: expect.stringContaining('https://'),
    });
    expect(build({ header: { format: 'TEXT', text: '{{1}}' } })).toMatchObject({ ok: false });
    expect(build({ buttons: [{ type: 'URL', text: 'Track', url: 'https://x.com/{{1}}' }] })).toMatchObject({
      ok: false,
      errorReason: expect.stringContaining('Track'),
    });
    expect(build({ header: { format: 'LOCATION' } })).toMatchObject({ ok: false });
  });
});
