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
