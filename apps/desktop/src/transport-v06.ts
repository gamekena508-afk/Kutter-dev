export function legacyNative(){return Boolean((window as any).__TAURI_INTERNALS__?.invoke)}
export async function webRpc<T>(method:string,params:Record<string,unknown>={}):Promise<T>{
 if(legacyNative()){const {invoke}=await import('@tauri-apps/api/core');const result=await invoke<{ok:boolean;result:T;error?:string}>('kutter_rpc',{method,params});if(!result.ok)throw Error(result.error||'Falha no gateway');return result.result;}
 const response=await fetch('/api/rpc',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Kutter-Local':'1','X-Kutter-Session':sessionStorage.getItem('kutter-web-proof')||''},body:JSON.stringify({method,params})});
 const result=await response.json();if(!response.ok||!result.ok)throw Error(result.error||'Falha no gateway local');return result.result;
}
