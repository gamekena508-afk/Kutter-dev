import type { JobStreamEvent } from './live-agent-events';

export type { JobStreamEvent };

export function legacyNative(){return Boolean((window as any).__TAURI_INTERNALS__?.invoke)}

let cachedProof: string | null = (() => {
  try {
    return sessionStorage.getItem('kutter-web-proof');
  } catch {
    return null;
  }
})();
let pendingSession: Promise<string> | null = null;

async function ensureSession(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedProof) return cachedProof;
  if (pendingSession) return pendingSession;
  pendingSession = (async () => {
    const response = await fetch('/api/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-Kutter-Local': '1'
      },
      body: '{}'
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload?.ok || typeof payload?.proof !== 'string' || !payload.proof) {
      throw Error(payload?.error || 'Falha ao iniciar sessão técnica local');
    }
    cachedProof = payload.proof;
    try {
      sessionStorage.setItem('kutter-web-proof', payload.proof);
    } catch {}
    return payload.proof;
  })().finally(() => {
    pendingSession = null;
  });
  return pendingSession;
}

async function callWebRpc<T>(method: string, params: Record<string, unknown>, proof: string): Promise<{ status: number; ok: boolean; body: any }> {
  const response = await fetch('/api/rpc', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      'X-Kutter-Local': '1',
      'X-Kutter-Session': proof
    },
    body: JSON.stringify({ method, params })
  });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok, body };
}

export async function webRpc<T>(method:string,params:Record<string,unknown>={}):Promise<T>{
  if(legacyNative()){
    const {invoke}=await import('@tauri-apps/api/core');
    const result=await invoke<{ok:boolean;result:T;error?:string}>('kutter_rpc',{method,params});
    if(!result.ok)throw Error(result.error||'Falha no gateway');
    return result.result;
  }
  let proof = await ensureSession(false);
  let res = await callWebRpc<T>(method, params, proof);
  if (res.status === 401) {
    cachedProof = null;
    try {
      sessionStorage.removeItem('kutter-web-proof');
    } catch {}
    proof = await ensureSession(true);
    res = await callWebRpc<T>(method, params, proof);
  }
  if (!res.ok || !res.body?.ok) {
    throw Error(res.body?.error || 'Falha no gateway local');
  }
  return res.body.result as T;
}

/**
 * Paginated catch-up over `chat.events` starting strictly from `afterSeq` (the consumed cursor).
 * Never skips events when more than one page (200 events) is queued.
 */
export async function fetchJobEventsPaginated({
  sessionId,
  runId = '',
  afterSeq = 0,
  pageSize = 200,
  maxPages = 25,
  rpc = webRpc
}: {
  sessionId: string;
  runId?: string;
  afterSeq?: number;
  pageSize?: number;
  maxPages?: number;
  rpc?: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
}): Promise<{ events: JobStreamEvent[]; lastSeq: number; hasMore: boolean }> {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(pageSize) || 200));
  let cursor = Math.max(0, Math.floor(afterSeq) || 0);
  const collected: JobStreamEvent[] = [];
  let hasMore = false;

  for (let page = 0; page < maxPages; page++) {
    const batch = await rpc<JobStreamEvent[]>('chat.events', {
      sessionId,
      ...(runId ? { runId } : {}),
      afterSeq: cursor,
      limit: safeLimit
    });
    if (!Array.isArray(batch) || batch.length === 0) {
      hasMore = false;
      break;
    }
    const before = cursor;
    for (const ev of batch) {
      collected.push(ev);
      if (typeof ev.seq === 'number' && ev.seq > cursor) {
        cursor = ev.seq;
      }
    }
    if (batch.length < safeLimit || cursor === before) {
      hasMore = false;
      break;
    }
    hasMore = true;
  }

  return { events: collected, lastSeq: cursor, hasMore };
}

export async function subscribeJobStream({
  sessionId,
  runId = '',
  afterSeq = 0,
  onEvent,
  onOpen,
  onError,
  signal
}: {
  sessionId: string;
  runId?: string;
  afterSeq?: number;
  onEvent: (ev: JobStreamEvent) => void;
  onOpen?: () => void;
  onError?: (err: unknown) => void;
  signal?: AbortSignal;
}): Promise<{ lastSeq: number; usedSse: boolean }> {
  let cursor = Math.max(0, Math.floor(afterSeq) || 0);
  if (legacyNative()) {
    return { lastSeq: cursor, usedSse: false };
  }
  try {
    let proof = await ensureSession(false);
    const openStream = async (activeProof: string) => {
      const params = new URLSearchParams({ sessionId, afterSeq: String(cursor) });
      if (runId) params.set('runId', runId);
      params.set('proof', activeProof);
      return await fetch(`/api/events?${params.toString()}`, {
        method: 'GET',
        credentials: 'same-origin',
        headers: {
          'X-Kutter-Local': '1',
          'X-Kutter-Session': activeProof
        },
        signal
      });
    };
    let response = await openStream(proof);
    if (response.status === 401) {
      cachedProof = null;
      try {
        sessionStorage.removeItem('kutter-web-proof');
      } catch {}
      proof = await ensureSession(true);
      response = await openStream(proof);
    }
    if (!response.ok || !response.body) {
      throw new Error(`SSE HTTP ${response.status}`);
    }
    onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() || '';
      for (const frame of frames) {
        if (!frame.trim() || frame.startsWith(':')) continue;
        let dataLine = '';
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        try {
          const parsed = JSON.parse(dataLine) as JobStreamEvent;
          if (typeof parsed.seq === 'number' && parsed.seq > cursor) {
            cursor = parsed.seq;
          }
          onEvent(parsed);
        } catch {}
      }
    }
    return { lastSeq: cursor, usedSse: true };
  } catch (err) {
    if (!signal?.aborted) onError?.(err);
    return { lastSeq: cursor, usedSse: false };
  }
}
