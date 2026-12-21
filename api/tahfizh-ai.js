// Batas waktu fungsi Vercel (detik). Gemini 2.5-flash + fallback Groq butuh lebih dari default 10 dtk.
export const config = { maxDuration: 30 };

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const geminiKeys = (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const groqKey = (process.env.GROQ_API_KEY || "").trim();

  // ---- Diagnosis & batas waktu total (agar tidak kena timeout Vercel tanpa jawaban) ----
  const errors = []; // alasan kegagalan (tanpa API key) -> dikirim ke klien & log Vercel
  const startedAt = Date.now();
  const BUDGET_MS = 25000;
  const remaining = () => BUDGET_MS - (Date.now() - startedAt);

  async function fetchWithTimeout(url, options, ms) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), Math.max(1000, Math.min(ms, remaining())));
    try {
      return await fetch(url, { ...options, signal: ctrl.signal });
    } finally {
      clearTimeout(t);
    }
  }

  async function callGroq(prompt, systemPrompt, opts = {}) {
    if (!groqKey) {
      errors.push("Groq: GROQ_API_KEY belum diisi di Vercel");
      return null;
    }
    if (remaining() < 2000) {
      errors.push("Groq: waktu habis sebelum dipanggil");
      return null;
    }
    try {
      const payload = {
        model: "llama-3.3-70b-versatile",
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
      };
      if (opts.json) payload.response_format = { type: "json_object" };
      const r = await fetchWithTimeout(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${groqKey}`,
          },
          body: JSON.stringify(payload),
        },
        12000
      );
      if (!r.ok) {
        const t = await r.text().catch(() => "");
        errors.push(`Groq HTTP ${r.status}: ${t.slice(0, 160)}`);
        return null;
      }
      const j = await r.json();
      const text = j?.choices?.[0]?.message?.content || null;
      if (!text) errors.push("Groq: jawaban kosong");
      return text;
    } catch (e) {
      errors.push(`Groq: ${e?.name === "AbortError" ? "timeout" : String(e?.message || e)}`);
      return null;
    }
  }

  async function callGemini(prompt, systemPrompt, opts = {}) {
    if (!geminiKeys.length) {
      errors.push("Gemini: GEMINI_API_KEY / GEMINI_API_KEYS belum diisi di Vercel");
      return null;
    }
    for (let i = 0; i < geminiKeys.length; i++) {
      if (remaining() < 2000) {
        errors.push("Gemini: waktu habis sebelum semua key dicoba");
        return null;
      }
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKeys[i])}`;
        const generationConfig = {
          temperature: 0.2,
          // Matikan "thinking" agar respons cepat (ringkasan tidak butuh penalaran panjang).
          thinkingConfig: { thinkingBudget: 0 },
        };
        if (opts.json) generationConfig.responseMimeType = "application/json";
        const r = await fetchWithTimeout(
          url,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig,
            }),
          },
          12000
        );
        if (!r.ok) {
          const t = await r.text().catch(() => "");
          errors.push(`Gemini key#${i + 1} HTTP ${r.status}: ${t.slice(0, 160)}`);
          continue;
        }
        const j = await r.json();
        const parts = j?.candidates?.[0]?.content?.parts || [];
        const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
        if (text) return text;
        errors.push(`Gemini key#${i + 1}: jawaban kosong (${j?.candidates?.[0]?.finishReason || j?.promptFeedback?.blockReason || "?"})`);
      } catch (e) {
        errors.push(`Gemini key#${i + 1}: ${e?.name === "AbortError" ? "timeout" : String(e?.message || e)}`);
      }
    }
    return null;
  }

  try {
    const body = req.body || {};

    // Mode 1: Fallback pencocokan kata di halaman aktif saja (tanpa pindah halaman)
    if (body.transcript) {
      const sys = 'Balas HANYA JSON valid: {"matchedWordIdx":number|null,"confidence":number}. Cocokkan transkrip ke index kata snippet pada halaman aktif saja.';
      const usr = `Transcript: ${body.transcript}\nCursor: ${body.cursorIdx}\nSnippet: ${body.snippet}`;
      const raw = (await callGroq(usr, sys)) || (await callGemini(usr, sys)) || "{}";
      const cleaned = String(raw).replace(/```json|```/g, "").trim();
      return res.status(200).json(JSON.parse(cleaned));
    }

    // Mode 2a: Ringkasan sesi otomatis (resume, saran, motivasi) setelah mic dihentikan (Mutqin / Ulang 7 Hari)
    if (body.mode === "post_session_mudawamah_plan") {
      const sysSum = [
        "Anda pendamping muraja'ah Al-Qur'an berdasarkan Panduan Tahfizh Metode Mudawamah (Pontren Izhharul Haq Garut).",
        "Tugas: beri ringkasan singkat setelah SATU sesi muraja'ah, berdasarkan data teks/log yang diberikan (BUKAN analisis suara, BUKAN vonis). Jangan mengarang data yang tidak ada.",
        'Balas HANYA JSON valid dengan kunci: {"resume":string,"saran":string,"motivasi":string}. Bahasa Indonesia, hangat, ringkas.',
        "resume = 2-3 kalimat: apa yang dibaca (pilar, juz, halaman), jumlah salah & intip, titik yang tercatat (sebut lokasi surah:ayat bila ada), dan posisi progres (putaran x/7 dan hari ke-x dari 7; atau bila cicilan.isPartial=true sebutkan juz baru terbaca x dari y halaman dan masih bisa dilanjutkan paling lambat besok).",
        "Catatan jenis 'Mandeg' dan 'Tidak maju' dicatat otomatis oleh aplikasi dan bisa kurang akurat (mis. suara tidak terbaca mic): sebut sebagai indikasi, jangan menuduh. Jenis 'Ulang dari awal halaman' hanya penanda pengulangan, bukan salah.",
        "saran = 2-4 poin pendek bernomor, dipisah baris baru, konkret sesuai aturan Mudawamah: 7 hari minimal 1 juz/hari; Hijau (<=2 salah) / Kuning (3-5) / Merah (>5); Kuning +3 hari -> 10 hari; Merah +3 hari lalu +4 hari -> 14 hari; 7 putaran yang selesai sebelum 7 hari tetap menunggu hari ke-7; jangan ziyadah juz baru sebelum juz aktif Hijau/Mutqin; pemeliharaan Mutqin berurutan 1 juz/hari untuk 1-10 juz, 2 juz/hari untuk 11-20 juz, 3 juz/hari untuk 21-30 juz; sertakan random start pada halaman lemah; bila ada titik rawan, sarankan mengulang dari awal halaman tempat lupa.",
        "motivasi = 1-2 kalimat tulus, tidak berlebihan dan tidak menggurui; boleh menyinggung istiqamah/mudawamah."
      ].join(" ");
      const usrSum = JSON.stringify({
        pilar: body.pillar,
        juz: body.juz,
        halaman: { dari: body.pageStart, sampai: body.pageEnd },
        halamanTerbaca: body.pagesRead,
        durasiDetik: body.durationSec,
        jumlahSalah: body.mistakesCount,
        jumlahIntipBuka: body.peeksCount,
        kualitasSesi: body.quality,
        putaranJuzTuntasSesiIni: !!body.roundCompleted,
        jumlahJuzMutqin: body.mutqinJuzCount,
        siklusJuz: body.juzCycle || null,
        cicilan: body.cicilan || null,
        titikCatatan: body.mistakes || [],
      });
      const rawSum =
        (await callGemini(usrSum, sysSum, { json: true })) ||
        (await callGroq(usrSum, sysSum, { json: true }));
      if (!rawSum) {
        console.error("[tahfizh-ai] ringkasan gagal:", errors.join(" | "));
        return res.status(503).json({ error: "AI tidak tersedia", detail: errors.join(" | ") });
      }
      let cleanedSum = String(rawSum).replace(/```json|```/g, "").trim();
      const a = cleanedSum.indexOf("{"), b = cleanedSum.lastIndexOf("}");
      if (a >= 0 && b > a) cleanedSum = cleanedSum.slice(a, b + 1);
      try {
        const j = JSON.parse(cleanedSum);
        const toText = (v) => (Array.isArray(v) ? v.join("\n") : String(v == null ? "" : v));
        return res.status(200).json({ resume: toText(j.resume), saran: toText(j.saran), motivasi: toText(j.motivasi) });
      } catch (_) {
        return res.status(200).json({ note: String(rawSum).trim() });
      }
    }

    // Mode 2: Kartu Evaluasi & Saran Rencana Muraja'ah (Metode Mudawamah)
    const sys = [
      "Anda pendamping muraja'ah Al-Qur'an berdasarkan Panduan Tahfizh Metode Mudawamah (Pontren Izhharul Haq Garut).",
      "Berikan output singkat dalam bahasa Indonesia (bukan vonis hukum/akustik):",
      "1) Indikasi Sesi (maks 2 kalimat: waqaf/mad/titik rawan).",
      "2) Rencana Berikutnya (mengacu aturan Mudawamah: 7 hari minimal 1 juz/hari; Kuning +3 hari -> 10 hari; Merah +3 hari lalu +4 hari -> 14 hari; jangan ziyadah juz baru sebelum juz aktif Hijau/Mutqin; pemeliharaan Mutqin berurutan 1 juz/hari untuk 1-10 juz, 2 juz/hari untuk 11-20 juz, 3 juz/hari untuk 21-30 juz; sertakan random start pada halaman lemah)."
    ].join(" ");

    const usr = JSON.stringify({
      pillar: body.pillar,
      page: body.page,
      juz: body.juz,
      surah: body.surah,
      ayah: body.ayah,
      mistakesCount: body.mistakesCount,
      peeksCount: body.peeksCount,
      durationSec: body.durationSec,
      mutqinJuzCount: body.mutqinJuzCount,
      juzCycle: body.juzCycle || null,
      mistakes: body.mistakes || [],
    });

    const note =
      (await callGemini(usr, sys)) ||
      (await callGroq(usr, sys)) ||
      "Tinjau tanda waqaf & titik rawan sesi ini. Ikuti siklus 7 hari (Kuning +3 hari, Merah +3/+4 hari) dan utamakan penguatan halaman lemah sebelum ziyadah juz baru.";

    return res.status(200).json({ note });
  } catch (e) {
    console.error("[tahfizh-ai] error:", String(e), errors.join(" | "));
    return res.status(500).json({ error: String(e), detail: errors.join(" | ") });
  }
}
