import { resolveDevice } from "@/lib/deviceCookie";
import { isUuid } from "@/lib/guestSessionServer";
import { BlastError, startBlast, advanceBlast } from "@/lib/blockBlastServer";
import { gameModuleErrorResponse } from "@/lib/guestGameAccessServer";

export async function POST(request:Request){
  const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"private, no-store"}});
  try{
    if(request.headers.get("origin")!==new URL(request.url).origin||request.headers.get("sec-fetch-site")==="cross-site")return json({ok:false,reason:"invalid-origin"},403);
    if(request.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json")return json({ok:false,reason:"json-required"},415);
    // Bound parsing and replay work; normal history is at most ~40 KB.
    const reader=request.body?.getReader();let bytes=0;const chunks:Uint8Array[]=[];
    if(reader){for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;
      if(bytes>65536){await reader.cancel();return json({ok:false,reason:"blast-invalid-history"},413);}chunks.push(value);}}
    const buffer=new Uint8Array(bytes);let offset=0;for(const chunk of chunks){buffer.set(chunk,offset);offset+=chunk.byteLength;}
    const text=new TextDecoder().decode(buffer);
    const b=JSON.parse(text),device=await resolveDevice(request);
    if(device.fresh)return json({ok:false,reason:"active_session_required"},401);
    const keys=b&&typeof b==="object"?Object.keys(b).sort().join(","):"";
    if(b?.action==="start"&&keys==="action,requestKey"&&isUuid(b.requestKey))return json({ok:true,...await startBlast(device.id,b.requestKey)});
    if((b?.action==="batch"||b?.action==="complete")&&keys==="action,attemptId,moves"&&isUuid(b.attemptId))return json({ok:true,...await advanceBlast(device.id,b.attemptId,b.moves,b.action==="complete")});
    return json({ok:false,reason:"blast-invalid-request"},400);
  }catch(error){
    if(error instanceof SyntaxError)return json({ok:false,reason:"blast-invalid-request"},400);
    if(error instanceof BlastError)return json({ok:false,reason:error.reason},error.status);
    const denied=gameModuleErrorResponse(error);if(denied)return denied;
    const e=error as {code?:string;message?:string};
    const reasons:Record<string,number>={"blast-attempt-not-found":404,"blast-attempt-expired":409,"blast-session-changed":409,"blast-history-conflict":409,"blast-invalid-history":400,"blast-too-fast":429,"blast-start-cooldown":429,"blast-configuration-disabled":403,"blast-player-changed":409,"blast-attempt-used":409};
    if(e?.code==="P0001"&&e.message&&reasons[e.message])return json({ok:false,reason:e.message},reasons[e.message]);
    return json({ok:false,reason:"blast-unavailable"},503);
  }
}
