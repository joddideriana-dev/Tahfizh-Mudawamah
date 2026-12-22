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

  // ---- Daftar model (bisa diganti tanpa ubah kode: env GEMINI_MODELS / GROQ_MODELS, dipisah koma) ----
  // Model lama (gemini-2.5-flash, llama-3.3-70b-versatile) sudah dihentikan. Urutan = dicoba dari kiri.
  const splitList = (v, def) => (v || def).split(",").map((x) => x.trim()).filter(Boolean);
  const GEMINI_MODELS = splitList(
    process.env.GEMINI_MODELS || process.env.GEMINI_MODEL,
    "gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.5-flash"
  );
  const GROQ_MODELS = splitList(
    process.env.GROQ_MODELS || process.env.GROQ_MODEL,
    "openai/gpt-oss-120b,openai/gpt-oss-20b"
  );
  // model yang terakhir berhasil dicoba lebih dulu (berlaku selama instance fungsi masih hangat)
  const pref = (list, good) => (good && list.includes(good) ? [good, ...list.filter((m) => m !== good)] : list);
  const short = (t, n = 110) => String(t || "").replace(/\s+/g, " ").slice(0, n);

  async function callGroq(prompt, systemPrompt, opts = {}) {
    if (!groqKey) {
      errors.push("Groq: GROQ_API_KEY belum diisi di Vercel");
      return null;
    }
    for (const model of pref(GROQ_MODELS, globalThis.__tahfizhGroqOk)) {
      // varian 1: reasoning ringan + JSON mode; varian 2: polos (kalau model menolak parameter)
      const variants = [{ reasoning_effort: "low", ...(opts.json ? { response_format: { type: "json_object" } } : {}) }, {}];
      for (const extra of variants) {
        if (remaining() < 2000) {
          errors.push("Groq: waktu habis");
          return null;
        }
        try {
          const r = await fetchWithTimeout(
            "https://api.groq.com/openai/v1/chat/completions",
            {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${groqKey}` },
              body: JSON.stringify({
                model,
                temperature: opts.temperature ?? 0.2,
                messages: [
                  { role: "system", content: systemPrompt },
                  { role: "user", content: prompt },
                ],
                ...extra,
              }),
            },
            12000
          );
          if (!r.ok) {
            const t = await r.text().catch(() => "");
            errors.push(`Groq ${model} HTTP ${r.status}: ${short(t)}`);
            if (r.status === 400) continue; // coba varian polos
            if (r.status === 401 || r.status === 403 || r.status === 429) return null; // key/kuota: model lain tak membantu
            break; // 404/5xx: model berikutnya
          }
          const j = await r.json();
          const text = j?.choices?.[0]?.message?.content || null;
          if (text) {
            globalThis.__tahfizhGroqOk = model;
            return text;
          }
          errors.push(`Groq ${model}: jawaban kosong`);
          break;
        } catch (e) {
          errors.push(`Groq ${model}: ${e?.name === "AbortError" ? "timeout" : short(e?.message || e)}`);
          break;
        }
      }
    }
    return null;
  }

  async function callGemini(prompt, systemPrompt, opts = {}) {
    if (!geminiKeys.length) {
      errors.push("Gemini: GEMINI_API_KEY / GEMINI_API_KEYS belum diisi di Vercel");
      return null;
    }
    for (let i = 0; i < geminiKeys.length; i++) {
      let nextKey = false;
      for (const model of pref(GEMINI_MODELS, globalThis.__tahfizhGeminiOk)) {
        if (nextKey) break;
        // Gemini 3.x: TANPA temperature/thinkingBudget (sudah tidak dianjurkan); pakai thinkingLevel rendah agar cepat.
        // Varian 2 = tanpa thinkingConfig, bila model menolak thinkingLevel.
        const variants = [{ thinkingConfig: { thinkingLevel: "low" } }, {}];
        for (const extra of variants) {
          if (remaining() < 2000) {
            errors.push("Gemini: waktu habis");
            return null;
          }
          try {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKeys[i])}`;
            const generationConfig = { ...extra };
            if (opts.json) generationConfig.responseMimeType = "application/json";
            const r = await fetchWithTimeout(
              url,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  systemInstruction: { parts: [{ text: systemPrompt }] },
                  contents: [{ role: "user", parts: [{ text: prompt }] }],
                  generationConfig,
                }),
              },
              12000
            );
            if (!r.ok) {
              const t = await r.text().catch(() => "");
              errors.push(`Gemini key#${i + 1} ${model} HTTP ${r.status}: ${short(t)}`);
              if (r.status === 400) continue; // coba varian tanpa thinkingConfig
              if (r.status === 401 || r.status === 403 || r.status === 429) { nextKey = true; }
              break; // 404/5xx: model berikutnya (atau key berikutnya)
            }
            const j = await r.json();
            const parts = j?.candidates?.[0]?.content?.parts || [];
            const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
            if (text) {
              globalThis.__tahfizhGeminiOk = model;
              return text;
            }
            errors.push(`Gemini ${model}: jawaban kosong (${j?.candidates?.[0]?.finishReason || j?.promptFeedback?.blockReason || "?"})`);
            break;
          } catch (e) {
            errors.push(`Gemini ${model}: ${e?.name === "AbortError" ? "timeout" : short(e?.message || e)}`);
            break;
          }
        }
        if (nextKey) break;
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
      // ---- Perlakuan dibedakan: Mutqin (Tahap 4, pemeliharaan) vs Ulang 7 Hari (Tahap 3, penguatan + evaluasi warna) ----
      const isMutqinPillar = /mutqin/i.test(String(body.pillar || ""));
      const nMutqin = Number(body.mutqinJuzCount) || 0;
      const jatahMutqin = nMutqin >= 21 ? 3 : nMutqin >= 11 ? 2 : 1; // tabel panduan: 1-10 juz=1, 11-20=2, 21-30=3 juz/hari
      const pagesRead = Number(body.pagesRead) || 0;
      const durMin = (Number(body.durationSec) || 0) / 60;
      const tempoBaca = {
        menitPerHalaman: pagesRead >= 1 && durMin > 0 ? Math.round((durMin / pagesRead) * 10) / 10 : null,
        patokan: "tartil sekitar 40 menit per juz (+-2 menit/halaman); jangan kurang dari 30 menit per juz (+-1,5 menit/halaman)",
      };
      const cyc = body.juzCycle || {};
      const hariKe = Math.min(7, Math.max(1, Number(cyc.daySpan) || 1));
      const fokusHari =
        hariKe === 1 ? "Hari 1: menguatkan hafalan setelah Tuntas, murajaah tanpa melihat mushaf, evaluasi warna."
        : hariKe === 2 ? "Hari 2: murajaah tanpa melihat mushaf, evaluasi warna."
        : hariKe === 3 ? "Hari 3: perhatikan bagian yang masih ragu; saat lupa mundur beberapa ayat atau lebih utama mulai dari awal halaman tempat ayat itu berada; evaluasi warna."
        : "Hari 4-7: murajaah 1 juz penuh, evaluasi warna.";

      const rulesCommon = [
        "Anda pendamping muraja'ah Al-Qur'an berdasarkan Panduan Tahfizh Metode Mudawamah (Pontren Izhharul Haq Garut). Ikuti HANYA aturan di bawah ini; jangan menambah aturan sendiri dan jangan mengarang angka.",
        "Tugas: beri ringkasan singkat setelah SATU sesi muraja'ah, berdasarkan data teks/log yang diberikan (BUKAN analisis suara, BUKAN vonis). Jangan mengarang data yang tidak ada.",
        'Balas HANYA JSON valid dengan kunci: {"resume":string,"saran":string,"motivasi":string}. Bahasa Indonesia, hangat, ringkas.',
        "Catatan jenis 'Mandeg' dan 'Tidak maju' dicatat otomatis oleh aplikasi dan bisa kurang akurat (mis. suara tidak terbaca mic): sebut sebagai indikasi, jangan menuduh. Jenis 'Ulang dari awal halaman' hanya penanda pengulangan, bukan salah.",
        "Kualitas sesi dari aplikasi: Hijau (<=2 salah), Kuning (3-5), Merah (>5).",
        "Bila tempoBaca.menitPerHalaman jauh lebih cepat dari patokan, ingatkan lembut agar tetap tartil dan bersuara; bila wajar, jangan dibahas.",
        "motivasi = 1-2 kalimat tulus, tidak berlebihan dan tidak menggurui; boleh menyinggung istiqamah/mudawamah."
      ];

      const rulesMutqin = [
        "PILAR: MUTQIN = Tahap 4, masa PEMELIHARAAN hafalan juz yang sudah Mutqin. Ini BUKAN masa Pengulangan 7 Hari.",
        "DILARANG membahas: putaran x/7, hari ke-x dari 7, keputusan warna, tambah 3/4 hari, atau 10/14 hari. Aturan itu hanya untuk Ulang 7 Hari. Kualitas sesi di sini hanya gambaran kelancaran sesi, bukan keputusan dan bukan penurunan status.",
        "resume = 2-3 kalimat: apa yang dibaca (juz, halaman), jumlah salah & intip, titik yang tercatat (sebut lokasi surah:ayat bila ada), dan posisi pemeliharaan: total juz Mutqin (panduanSesi.totalJuzMutqin) dan jatah minimal murajaah per hari (panduanSesi.jatahMutqinPerHari). Bila cicilan.isPartial=true sebutkan juz terbaca x dari y halaman dan lanjutkan di hari yang sama (toleransi aplikasi paling lambat besok).",
        "saran = 2-3 poin pendek bernomor, dipisah baris baru, hanya dari aturan Mutqin: (a) murajaah juz Mutqin berurutan, minimal jatahMutqinPerHari juz per hari (1-10 juz: 1/hari, 11-20: 2/hari, 21-30: 3/hari), contoh 3 juz Mutqin (28-30): hari 1 juz 28, hari 2 juz 29, hari 3 juz 30, lalu kembali ke juz 28; (b) bila ada titik rawan/lupa, ulangi dari awal halaman tempat lupa (atau mundur beberapa ayat), beri latihan tambahan pada halaman itu, baca terjemah dan tadabur, tanpa menghentikan rotasi harian; lakukan random start pada beberapa titik; (c) murajaah Mutqin boleh dicatat bila dibaca saat tahajud/shalat sunnah, menunggu, atau perjalanan, dengan tetap menjaga adab terhadap Al-Qur'an (tidak di kamar mandi/tempat kotor); juz yang belum tuntas boleh diteruskan di waktu lain pada hari yang sama.",
        "Status Mutqin tetap perlu dipelihara: sebut bahwa ragu/lupa itu wajar dan solusinya konsisten murajaah berurutan, bukan merasa sia-sia."
      ];

      const rulesUlang = [
        "PILAR: ULANG 7 HARI = Tahap 3, masa penguatan juz yang baru TUNTAS dengan EVALUASI WARNA. Belum Mutqin.",
        "resume = 2-3 kalimat: apa yang dibaca (juz, halaman), jumlah salah & intip, titik yang tercatat (sebut lokasi surah:ayat bila ada), dan posisi progres: putaran x/7 dan hari ke-x dari 7 (dari juzCycle.roundCount dan juzCycle.daySpan); bila cicilan.isPartial=true sebutkan juz baru terbaca x dari y halaman dan masih bisa dilanjutkan paling lambat besok. Sebut warna sesi ini sebagai indikasi.",
        "saran = 2-4 poin pendek bernomor, dipisah baris baru, hanya dari aturan Ulang 7 Hari: (a) fokus hari ini sesuai panduanSesi.fokusHariIni; standar minimal murajaah 1 juz penuh setiap hari (lebih dari 1 kali lebih utama); (b) bila ada titik ragu/lupa: mundur beberapa ayat atau lebih utama mulai dari awal halaman tempat lupa, perkuat halaman lemah (ulang-ulang, baca terjemah, tadabur) sambil tetap menjaga murajaah 1 juz penuh, dan lakukan random start; (c) bila putaran sudah 7 atau hari sudah 7: keputusan pada hari ke-7 menurut warna: Hijau = Mutqin dan boleh ziyadah juz baru; Kuning = tambah 3 hari (total 10 hari); Merah = tambah 3 hari lalu bila belum stabil tambah 4 hari (total 14 hari); setelah 14 hari lanjut sampai Hijau. Putaran 7 yang selesai sebelum hari ke-7 tetap menunggu hari ke-7. Sebelum hari ke-7 jangan memberi keputusan akhir, cukup indikasi warna; (d) ingatkan: jangan ziyadah juz baru sebelum juz yang diproses lulus Hijau/Mutqin.",
        "Boleh menyebut Self-Test (tutup mushaf, baca 1 juz, tandai ragu tanpa buru-buru membuka mushaf, cek setelahnya) bila relevan."
      ];

      // ---- Variasi bahasa: gaya dipilih acak tiap sesi; isi aturan Mudawamah tidak berubah ----
      const acak = (arr) => arr[Math.floor(Math.random() * arr.length)];
      const gayaBahasa = [
        "Variasi hanya pada GAYA BAHASA; angka, aturan, dan fakta sesi tetap persis.",
        "Gaya sesi ini: " + acak([
          "seperti ustadz pembimbing yang tenang dan kebapakan.",
          "seperti teman setoran yang akrab namun tetap santun.",
          "lugas dan ringkas, langsung ke hal yang perlu dibenahi.",
          "penuh apresiasi, mulai dari hal yang sudah berjalan baik menurut data.",
          "reflektif, mengajak santri menengok kembali bacaannya.",
        ]),
        "Sudut motivasi: " + acak([
          "istiqamah sedikit demi sedikit.",
          "syukur atas kesempatan membersamai Al-Qur'an hari ini.",
          "lupa itu wajar dan menjadi alasan untuk kembali mengulang.",
          "adab dan kehadiran hati saat membaca.",
          "kesabaran dalam menjaga hafalan.",
        ]),
        "Variasikan kalimat pembuka dan susunan kalimat; hindari pembuka klise seperti 'Alhamdulillah, Anda telah'.",
        "Jangan mengutip ayat atau hadits.",
        "Bila ada ringkasanSebelumnya, itu hanya pembanding: jangan mengulang pembuka, frasa, atau motivasinya, dan jangan mengambil datanya.",
      ];
      const sysSum = rulesCommon.concat(isMutqinPillar ? rulesMutqin : rulesUlang, gayaBahasa).join(" ");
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
        siklusJuz: isMutqinPillar ? null : (body.juzCycle || null),
        cicilan: body.cicilan || null,
        titikCatatan: body.mistakes || [],
        ringkasanSebelumnya: body.ringkasanSebelumnya || null,
        panduanSesi: isMutqinPillar
          ? { totalJuzMutqin: nMutqin, jatahMutqinPerHari: jatahMutqin, tempoBaca }
          : { hariKe, fokusHariIni: fokusHari, tempoBaca },
      });
      const rawSum =
        (await callGemini(usrSum, sysSum, { json: true })) ||
        (await callGroq(usrSum, sysSum, { json: true, temperature: 0.7 }));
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
