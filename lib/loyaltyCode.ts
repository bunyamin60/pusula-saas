export const LOYALTY_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export type LoyaltyCustomerPreview = {
  customerName: string;
  campaignModel: "PER_ITEM" | "PER_PURCHASE";
  stampGoal: number;
  balance: number;
  expiresAt: string;
};
export function normalizeLoyaltyCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const code = value.replace(/[\s-]/g, "").toUpperCase();
  // New codes are numeric. Retain parsing for in-flight pre-deployment receipts;
  // the new cashier never offers a 16-character input and issuance never emits it.
  return /^[0-9]{6}$/.test(code) || /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{16}$/.test(code) ? code : null;
}
export function loyaltyNotice(reason: string): string {
  const messages: Record<string, string> = {
    "loyalty-code-attempt-limit": "Çok fazla kod denemesi. Bir dakika bekleyin.",
    "loyalty-code-invalid": "Müşteri kodu geçersiz veya süresi dolmuş. Yeni kod isteyin.",
    "loyalty-code-used": "Bu kod kullanılmış. Yeni işlem için yeni kod gerekir.",
    "loyalty-code-session-required": "Müşterinin masa oturumu güncel değil. Kartını yeniden açmasını isteyin.",
    "loyalty-player-session-required": "Müşteri hesabı doğrulanmalı. Google ile yeniden giriş yapılabilir.",
    "loyalty-code-throttled": "Yeni kod için 10 saniye bekleyin.",
    "loyalty-campaign-changed": "Kampanya değişmiş. Yeniden eşleştirip önizlemeyi kontrol edin.",
    "loyalty-module-disabled": "Bu işletmede sadakat açık değil.",
    "loyalty-self-award-forbidden": "Kendi hesabınıza damga veremezsiniz.",
    "loyalty-idempotency-conflict": "İşlem anahtarı farklı bilgilerle kullanılmış. İşlemi kontrol edin.",
    "loyalty-purchase-conflict": "Bu alışveriş referansı farklı bilgilerle kaydedilmiş.",
    "loyalty-owner-required": "İşletme sahibi yetkisi gerekli.",
    "loyalty-reward-not-found": "Seçilen ödül bu müşteriye veya işletmeye ait değil. Yeniden eşleştirin.",
    "loyalty-reward-already-used": "Bu ödül daha önce kullanılmış. Yeni kodla güncel ödülleri kontrol edin.",
    "weekly-prize-used": "Bu ödül daha önce kullanılmış.",
    "weekly-prize-expired": "Bu ödülün geçerlilik süresi dolmuş.",
    "weekly-games-required": "Oyun ödülleri için oyun paketi gerekli.",
    "loyalty-redemption-conflict": "Bu kullanım referansı başka bir işlemde kayıtlı. İşlemi kontrol edin.",
    "loyalty-self-redemption-forbidden": "Kendi hesabınızın ödülünü kullanıma alamazsınız.",
    "loyalty-schema-unavailable": "Sadakat altyapısı henüz hazır değil. İşlem yapılamıyor.",
    "unauthenticated": "İşletmeci oturumunuz sona ermiş. Yeniden giriş yapın.",
  };
  return messages[reason] ?? "İşlem tamamlanamadı. Sonuç belirsizse aynı işlemle tekrar deneyin. Ayarları ve bağlantınızı kontrol edin.";
}
