import "server-only";
import { randomInt } from "node:crypto";
import { BLOCK_SHAPES } from "@/lib/blockShapes";
import { BLAST_RULES_VERSION, BLAST_SEQUENCE_SIZE, parseBlastMoves, replayBlast } from "@/lib/blockBlastRules";
import { requireGuestGames, throwGameAccrualError } from "@/lib/guestGameAccessServer";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { getGameLeaderboard } from "@/lib/leaderboardServer";

export class BlastError extends Error { constructor(public reason:string,public status=400){super(reason);} }
type Attempt = {id:string;rules_version:number;pieces:number[];issued_count:number;moves:unknown;revision:number;expires_at:string;eligible_at_start:boolean;status:string;receipt:Record<string,unknown>|null};
function attempt(data:unknown):Attempt {
  const a=data as Attempt|null;
  if (!a || !a.id || a.rules_version!==BLAST_RULES_VERSION || !Array.isArray(a.pieces) || !Number.isInteger(a.revision)) throw new BlastError("blast-unavailable",503);
  return a;
}
function publicAttempt(a:Attempt) {
  return {attemptId:a.id,rulesVersion:a.rules_version,pieces:a.pieces.slice(0,a.issued_count),
    checkpointMoves:parseBlastMoves(a.moves),revision:a.revision,expiresAt:a.expires_at,eligibleForLeague:a.eligible_at_start,status:a.status,receipt:a.receipt};
}
export async function startBlast(guestId:string,requestKey:string) {
  const context=await requireGuestGames(guestId);
  const {data,error}=await getSupabaseAdmin().rpc("start_blockblast_attempt",{
    p_guest:guestId,p_session:context.sessionId,p_request_key:requestKey,
    p_pieces:Array.from({length:BLAST_SEQUENCE_SIZE},()=>randomInt(BLOCK_SHAPES.length)),
  });
  if(error)throwGameAccrualError(error);
  return publicAttempt(attempt(data));
}
export async function advanceBlast(guestId:string,attemptId:string,input:unknown,complete:boolean) {
  const moves=parseBlastMoves(input);if(!moves)throw new BlastError("blast-invalid-history");
  const context=await requireGuestGames(guestId);
  const client=getSupabaseAdmin();
  const {data,error}=await client.rpc("read_blockblast_attempt",{p_guest:guestId,p_session:context.sessionId,p_attempt:attemptId});
  if(error)throwGameAccrualError(error);
  const a=attempt(data);
  const prefix=parseBlastMoves(a.moves);if(!prefix)throw new BlastError("blast-unavailable",503);
  if(JSON.stringify(moves.slice(0,prefix.length))!==JSON.stringify(prefix))throw new BlastError("blast-history-conflict",409);
  if(!complete&&a.status==="active"&&prefix.length>0&&moves.length===prefix.length&&a.issued_count>moves.length)return publicAttempt(a);
  let replay;
  try{replay=replayBlast(a.pieces.slice(0,a.issued_count),moves);}catch{throw new BlastError("blast-invalid-move");}
  if(complete?!replay.over:(!replay.needsPieces||replay.over||moves.length!==a.issued_count))throw new BlastError("blast-not-finished");
  // No raw score, duration, identity, trust flag or piece choice from the client.
  const committed=await client.rpc("advance_blockblast_attempt",{p_guest:guestId,p_session:context.sessionId,p_attempt:attemptId,
    p_revision:a.revision,p_moves:moves,p_verified_score:replay.score,p_complete:complete});
  if(committed.error)throwGameAccrualError(committed.error);
  const next=attempt(committed.data);
  let entry=null;
  if(complete&&next.receipt?.accepted){const list=await getGameLeaderboard({guestId,gameKey:"blockblast"});entry=list.find(e=>e.isCurrent)??null;}
  return {...publicAttempt(next),rawScore:replay.score,entry};
}
