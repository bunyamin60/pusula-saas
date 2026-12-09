import { FIELD, type FootballMatch } from "@/lib/headFootballPhysics";

const mint = "#86f7c2", coral = "#ff8b76";
function pill(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill: string) {
  c.beginPath(); c.roundRect(x, y, w, h, r); c.fillStyle = fill; c.fill();
}
/** All artwork is drawn here from original geometry; no licensed game assets. */
export function drawFootball(c: CanvasRenderingContext2D, s: FootballMatch, caption = "İKİ TELEFON. TEK SAHA.") {
  const sky = c.createLinearGradient(0, 0, 0, 500); sky.addColorStop(0, "#101d35"); sky.addColorStop(1, "#244b50");
  c.fillStyle = sky; c.fillRect(0, 0, FIELD.width, FIELD.height);
  // Stadium roof, lights and an intentionally stylised crowd.
  c.fillStyle = "#0d182b"; c.fillRect(0, 84, 1000, 150);
  for (let j = 0; j < 3; j++) for (let i = 0; i < 43; i++) {
    c.fillStyle = ["#39515d", "#52736f", "#735d62", "#293b55"][(i * 7 + j * 3) % 4];
    c.beginPath(); c.arc(16 + i * 23, 119 + j * 30, 5, 0, Math.PI * 2); c.fill();
  }
  for (const x of [105, 895]) {
    const glow = c.createRadialGradient(x, 55, 2, x, 55, 210); glow.addColorStop(0, "#fff5c943"); glow.addColorStop(1, "#fff5c900");
    c.fillStyle = glow; c.fillRect(x - 210, 0, 420, 255);
    pill(c, x - 53, 40, 106, 12, 4, "#f5f0d0");
    for (let i = 0; i < 5; i++) pill(c, x - 48 + i * 20, 43, 12, 5, 1, "#fffef2");
  }
  c.fillStyle = "#b4d9cc"; c.font = "bold 12px system-ui"; c.textAlign = "center";
  c.fillText("ARADA ARENA  /  KAFE DERBİSİ", 500, 127);
  pill(c, 365, 144, 270, 33, 16, "#15283b");
  c.fillStyle = "#f2edce"; c.font = "bold 13px system-ui"; c.fillText(caption, 500, 165);
  const turf = c.createLinearGradient(0, 226, 0, 430); turf.addColorStop(0, "#305d58"); turf.addColorStop(1, "#1b3837");
  c.fillStyle = turf; c.fillRect(0, 226, 1000, 210);
  c.fillStyle = "#ffffff06";
  for (let i = 0; i < 10; i += 2) c.fillRect(i * 100, 226, 100, 163);
  c.strokeStyle = "#acd1b72b"; c.lineWidth = 2;
  c.strokeRect(48, 242, 904, 145);
  c.beginPath(); c.moveTo(500, 242); c.lineTo(500, 388); c.stroke();
  c.beginPath(); c.ellipse(500, 318, 64, 40, 0, 0, Math.PI * 2); c.stroke();
  // Goal nets and pale crossbars. The open goal plane matches the physics.
  for (const left of [true, false]) {
    c.save(); if (!left) { c.translate(1000, 0); c.scale(-1, 1); }
    c.fillStyle = "#091725a0"; c.fillRect(2, FIELD.goalTop, 46, 134);
    c.strokeStyle = "#ddeee443"; c.lineWidth = 1;
    for (let x = 4; x < 48; x += 11) { c.beginPath(); c.moveTo(x, 254); c.lineTo(x, 388); c.stroke(); }
    for (let y = 256; y < 388; y += 11) { c.beginPath(); c.moveTo(2, y); c.lineTo(48, y); c.stroke(); }
    c.strokeStyle = left ? mint : coral; c.lineWidth = 7; c.lineCap = "round";
    c.beginPath(); c.moveTo(3, 386); c.lineTo(3, 254); c.lineTo(48, 254); c.stroke();
    c.restore();
  }
  c.fillStyle = "#9ad5aa"; c.fillRect(0, 388, 1000, 4);
  c.fillStyle = "#0c232a"; c.fillRect(0, 392, 1000, 108);
  c.fillStyle = "#263f44"; c.fillRect(0, 398, 1000, 2);
  // Distinct original characters: mint captain with dark curls; coral captain
  // with auburn topknot. Their uniforms and faces use independent geometry.
  s.players.forEach((p, i) => {
    const color = i === 0 ? mint : coral;
    c.fillStyle = "#00000035"; c.beginPath(); c.ellipse(p.x, 385, 33, 6, 0, 0, Math.PI * 2); c.fill();
    c.save(); c.translate(p.x, p.y); c.scale(p.facing, 1);
    const stride = Math.sin(s.ticks * 0.13) * Math.min(4, Math.abs(p.vx) / 50);
    pill(c, -20, 17 + stride, 18, 12, 5, "#f6f0da");
    pill(c, 2 + (p.kickFlash > 0 ? 15 : 0), 17 - stride, 24, 12, 5, "#f6f0da");
    pill(c, -20, -8, 40, 27, 9, color);
    c.fillStyle = "#16373f"; c.fillRect(-5, -7, 9, 26);
    c.fillStyle = "#fff2cd"; c.font = "bold 12px system-ui"; c.textAlign = "center"; c.fillText(i === 0 ? "7" : "9", 11, 10);
    pill(c, -26, -34, 52, 41, 19, i === 0 ? "#c89168" : "#e7ac83");
    c.fillStyle = i === 0 ? "#26313b" : "#733b39";
    c.beginPath(); c.ellipse(-4, -35, 26, 15, -0.1, 0, Math.PI * 2); c.fill();
    if (i === 0) for (const x of [-21, -11, 0, 10]) { c.beginPath(); c.arc(x, -42, 8, 0, Math.PI * 2); c.fill(); }
    else { c.beginPath(); c.arc(-16, -51, 10, 0, Math.PI * 2); c.fill(); }
    c.fillStyle = "#fff9ec"; c.beginPath(); c.ellipse(12, -18, 6, 7, 0, 0, Math.PI * 2); c.fill();
    c.fillStyle = "#173036"; c.beginPath(); c.arc(15, -17, 3, 0, Math.PI * 2); c.fill();
    c.strokeStyle = "#704535"; c.lineWidth = 2; c.beginPath(); c.arc(14, -7, 5, 0.1, 1.8); c.stroke();
    if (p.kickFlash > 0) { c.strokeStyle = color; c.lineWidth = 3; c.beginPath(); c.arc(27, 8, 23, -0.8, 0.8); c.stroke(); }
    c.restore();
  });
  const b = s.ball;
  c.fillStyle = "#00000040"; c.beginPath(); c.ellipse(b.x, 385, Math.max(6, 16 - (388 - b.y) / 32), 4, 0, 0, Math.PI * 2); c.fill();
  c.save(); c.translate(b.x, b.y); c.rotate(b.x / 24);
  c.fillStyle = "#fff5da"; c.strokeStyle = "#102b32"; c.lineWidth = 2;
  c.beginPath(); c.arc(0, 0, 15, 0, Math.PI * 2); c.fill(); c.stroke();
  c.fillStyle = "#203844"; c.beginPath();
  for (let i = 0; i < 5; i++) { const a = i * Math.PI * 2 / 5; c.lineTo(Math.cos(a) * 6, Math.sin(a) * 6); }
  c.closePath(); c.fill();
  for (let i = 0; i < 5; i++) { const a = i * Math.PI * 2 / 5; c.beginPath(); c.moveTo(Math.cos(a) * 6, Math.sin(a) * 6); c.lineTo(Math.cos(a) * 15, Math.sin(a) * 15); c.stroke(); }
  c.restore();
  if (s.phase === "goal") {
    const color = s.lastScorer === 0 ? mint : coral;
    for (let i = 0; i < 40; i++) {
      const progress = 1.65 - s.phaseTime, x = (i * 131 + progress * (i % 2 ? 45 : -45) + 1000) % 1000;
      c.fillStyle = [color, "#ffe19b", "#f3f1d9"][i % 3];
      c.fillRect(x, 60 + ((i * 47 + progress * 100) % 280), 5, 9);
    }
  }
}
