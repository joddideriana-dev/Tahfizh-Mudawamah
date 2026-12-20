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

  async function callGroq(prompt, systemPrompt) {
    if (!groqKey) return null;
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${groqKey}`,
      },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        temperature: 0.2,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
      }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.choices?.[0]?.message?.content || null;
  }

  async function callGemini(prompt, systemPrompt) {
    for (const key of geminiKeys) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`;
        const r = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.2 },
          }),
        });
        if (!r.ok) continue;
        const j = await r.json();
        const text = j?.candidates?.[0]?.content?.parts?.[0]?.text || null;
        if (text) return text;
      } catch (_) {}
    }
    return null;
  }

  try {
    const body = req.body || {};

    // Mode 1: Fallback pencocokan transkrip non-Arab
    if (body.transcript) {
      const sys = 'Balas HANYA JSON valid: {"matchedWordIdx":number|null,"confidence":number}. Cocokkan transkrip ke index kata snippet terdekat.';
      const usr = `Transcript: ${body.transcript}\nCursor: ${body.cursorIdx}\nSnippet: ${body.snippet}`;
      const raw = (await callGroq(usr, sys)) || (await callGemini(usr, sys)) || "{}";
      const cleaned = String(raw).replace(/```json|```/g, "").trim();
      return res.status(200).json(JSON.parse(cleaned));
    }

    // Mode 2: Kartu evaluasi pasca-sesi
    const sys = "Anda asisten muraja'ah Al-Qur'an. Berikan catatan indikasi singkat (maks 2 kalimat, bahasa Indonesia, bukan vonis hukum/akustik).";
    const usr = JSON.stringify({
      pillar: body.pillar,
      page: body.page,
      surah: body.surah,
      ayah: body.ayah,
      mistakesCount: body.mistakesCount,
      peeksCount: body.peeksCount,
      mistakes: body.mistakes || [],
    });
    const note =
      (await callGemini(usr, sys)) ||
      (await callGroq(usr, sys)) ||
      "Tinjau kembali tanda waqaf dan panjang mad di titik rawan sesi ini.";

    return res.status(200).json({ note });
  } catch (e) {
    return res.status(500).json({ error: String(e) });
  }
}
