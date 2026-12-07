import { type BlastMove } from "@/lib/blockBlastRules";
export type BlastAttempt = {
 attemptId:string;rulesVersion:number;pieces:number[];checkpointMoves:BlastMove[];revision:number;
 expiresAt:string;eligibleForLeague:boolean;status:string;receipt:{accepted:boolean;reason?:string;rawScore:number;duplicate?:boolean}|null;
 rawScore?:number;entry?:{rank:number}|null;
};
export async function blastRequest(body:unknown):Promise<BlastAttempt> {
 const r=await fetch("/api/blockblast/attempt",{method:"POST",credentials:"same-origin",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
 const data=await r.json();if(!r.ok||data?.ok!==true)throw Error(data?.reason??"blast-unavailable");
 return data;
}
export function blastMessage(error:unknown):string {
 const key=error instanceof Error?error.message:"";
 const messages:Record<string,string>={
  "venue_verification_required":"Lig ve XP kaydı için mekan doğrulaması gerekli.",
  "blast-attempt-expired":"Oyun oturumunun süresi doldu. Yeni oyun başlatın.",
  "blast-session-changed":"Masa oturumu değişti. Yeni oyun başlatın.",
  "blast-player-changed":"Oyuncu hesabı değişti. Yeni oyun başlatın.",
  "blast-start-cooldown":"Yeni oyun için birkaç saniye bekleyin.",
  "blast-too-fast":"Hamleler henüz doğrulanamadı. Biraz bekleyip tekrar deneyin.",
  "blast-history-conflict":"Oyun başka bir sekmede güncellendi. Sayfayı yenileyin.",
  "blast-invalid-move":"Hamle geçmişi doğrulanamadı. Yeni oyun başlatın.",
  "active_session_required":"Aktif masa oturumu gerekli. Masa QR'ından tekrar giriş yapın.",
  "module-disabled":"Bu işletmede oyun paketi açık değil.",
 };
 return messages[key]??"Oyun sunucusuna ulaşılamadı. Tekrar deneyin.";
}
