import { describe, expect, it, vi } from 'vitest';
import { MetaGraphClient } from '../../src/common/services/metaGraphClient';
import type { AppEnv } from '../../src/config/env';

const env = { NODE_ENV: 'test', META_GRAPH_API_VERSION: 'v21.0' } as AppEnv;

async function sentBody(messagingAccountId?: string | null) {
  const fetchMock = vi.fn(
    async (_url: unknown, _init?: RequestInit) =>
      new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] }), { status: 200 })
  );
  const client = new MetaGraphClient(env, fetchMock as unknown as typeof fetch);
  await client.sendWhatsAppMessage({
    phoneNumberId: 'phone-1',
    messagingAccountId,
    accessToken: 'test-token',
    to: '919999999999',
    type: 'template',
    templateName: 'hello',
  });
  return JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
}

describe('Paying account on outbound WhatsApp messages', () => {
  it('names the connected account so Meta does not pick another one on the same number', async () => {
    expect(await sentBody('waba-1')).toMatchObject({
      messaging_account_id: 'waba-1',
      type: 'template',
    });
  });

  it('leaves the field out when the account is not known', async () => {
    expect(await sentBody(null)).not.toHaveProperty('messaging_account_id');
  });
});
