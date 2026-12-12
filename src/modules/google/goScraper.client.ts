import { z } from 'zod';

const createJobResponseSchema = z.object({
  id: z.string().trim().min(1),
});

const goJobStatusSchema = z.object({
  ID: z.string(),
  Name: z.string().optional(),
  Date: z.string().optional(),
  Status: z.enum(['pending', 'working', 'ok', 'failed']),
});

export type GoScraperJobStatus = 'pending' | 'working' | 'ok' | 'failed';

export interface CreateGoScraperJobInput {
  name: string;
  keywords: string[];
  lang?: string;
  depth?: number;
  email?: boolean;
  maxTimeSec?: number;
}

export interface GoScraperJobInfo {
  id: string;
  status: GoScraperJobStatus;
  name?: string;
  date?: string;
}

export class GoScraperClientError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number
  ) {
    super(message);
    this.name = 'GoScraperClientError';
  }
}

export class GoScraperClient {
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;

  constructor(
    baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    requestTimeoutMs = 15_000
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.requestTimeoutMs = requestTimeoutMs;
  }

  async createJob(input: CreateGoScraperJobInput): Promise<{ id: string }> {
    const payload = {
      name: input.name,
      keywords: input.keywords,
      lang: (input.lang || 'en').slice(0, 2).toLowerCase(),
      depth: input.depth ?? 5,
      email: input.email ?? true,
      fast_mode: false,
      extra_reviews: false,
      max_time: input.maxTimeSec ?? 180,
    };

    const res = await this.request('/api/v1/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const json = await res.json().catch(() => null);
    const parsed = createJobResponseSchema.safeParse(json);
    if (!parsed.success) {
      throw new GoScraperClientError('Invalid createJob response from Go scraper service');
    }
    return parsed.data;
  }

  async getJob(externalJobId: string): Promise<GoScraperJobInfo> {
    const res = await this.request(`/api/v1/jobs/${encodeURIComponent(externalJobId)}`, {
      method: 'GET',
    });

    const json = await res.json().catch(() => null);
    const parsed = goJobStatusSchema.safeParse(json);
    if (!parsed.success) {
      throw new GoScraperClientError('Invalid getJob response from Go scraper service');
    }
    return {
      id: parsed.data.ID,
      status: parsed.data.Status,
      name: parsed.data.Name,
      date: parsed.data.Date,
    };
  }

  async downloadCsv(externalJobId: string): Promise<string> {
    const res = await this.request(
      `/api/v1/jobs/${encodeURIComponent(externalJobId)}/download`,
      { method: 'GET' },
      30_000
    );
    return res.text();
  }

  async deleteJob(externalJobId: string): Promise<void> {
    await this.request(`/api/v1/jobs/${encodeURIComponent(externalJobId)}`, {
      method: 'DELETE',
    });
  }

  private async request(path: string, init: RequestInit, timeoutMs = this.requestTimeoutMs): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      throw new GoScraperClientError(`Go scraper service unreachable: ${msg}`);
    }

    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errJson = (await res.json()) as { message?: string; error?: string };
        if (errJson?.message) detail = errJson.message;
        else if (errJson?.error) detail = errJson.error;
      } catch {
        // ignore non-JSON error body
      }
      throw new GoScraperClientError(`Go scraper request failed: ${detail}`, res.status);
    }

    return res;
  }
}
