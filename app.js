/* ============================================================
   Diktierstudio v2.0 – Hauptlogik
   Transkription: OpenAI oder Gemini | Aufbereitung: Claude oder Gemini
   Speicherung: IndexedDB (lokal), Profile mit Sichttrennung
   ============================================================ */

"use strict";

/* ---------------- Konstanten ---------------- */

const MAX_REC_SECONDS = 20 * 60;
const WARN_REC_SECONDS = 19 * 60;
const GEMINI_MAX_AUDIO_BYTES = 14 * 1024 * 1024; // ~10 Min. Diktat, Grenze des Direktversands

const STYLES = [
  { id: "clean",  label: "Bereinigt" },
  { id: "formal", label: "Formell" },
  { id: "casual", label: "Locker" },
  { id: "raw",    label: "Roh" }
];

const STYLE_PROMPTS = {
  clean:  "Bereinige das Diktat behutsam: entferne Fuellwoerter (aeh, aehm, halt, quasi, sozusagen), Versprecher, Wortwiederholungen und Selbstkorrekturen. Setze korrekte Interpunktion, Gross-/Kleinschreibung und sinnvolle Absaetze. Wenn der Sprecher sich selbst korrigiert (z. B. 'um zwei, nein, um drei'), uebernimm nur die korrigierte Fassung. Veraendere Inhalt, Wortwahl und Ton ansonsten NICHT.",
  formal: "Forme das Diktat in einen professionellen, leicht formellen Text um, geeignet fuer geschaeftliche E-Mails und Dokumente: Fuellwoerter und Versprecher entfernen, vollstaendige Saetze, korrekte Interpunktion, sinnvolle Absaetze, sachlicher Ton. Der Inhalt und alle Fakten bleiben unveraendert.",
  casual: "Forme das Diktat in einen lockeren, natuerlichen Text um, geeignet fuer Chat-Nachrichten: Fuellwoerter und Versprecher entfernen, kurze klare Saetze, korrekte Interpunktion. Ton freundlich und direkt, keine Foermlichkeit. Der Inhalt bleibt unveraendert."
};

const TAG_COLORS = [
  "#4f7cff", "#8b5cf6", "#3dd68c", "#ffb020", "#ff5c6c",
  "#22c8dd", "#ff7ad9", "#a3e635", "#f97316", "#94a3b8"
];

const LS_KEYS = {
  openai: "ds_key_openai",
  anthropic: "ds_key_anthropic",
  gemini: "ds_key_gemini",
  lang: "ds_lang",
  style: "ds_style",
  stt: "ds_model_stt",
  llm: "ds_model_llm",
  geminiModel: "ds_model_gemini",
  provStt: "ds_prov_stt",
  provLlm: "ds_prov_llm",
  dictLegacy: "ds_dictionary"
};

const LANG_NAMES = {
  de: "Deutsch", en: "Englisch", fr: "Franzoesisch", es: "Spanisch",
  it: "Italienisch", nl: "Niederlaendisch", pl: "Polnisch", tr: "Tuerkisch", ru: "Russisch"
};

/* ---------------- Kleine Helfer ---------------- */

const $ = (id) => document.getElementById(id);

function toast(msg, isError = false) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.toggle("error", isError);
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 3400);
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
}

function fmtDate(ts) {
  return new Date(ts).toLocaleString("de-DE", {
    day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit"
  }) + " Uhr";
}

function wordCount(text) {
  if (!text) return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function uid() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 9);
}

function getSetting(key, fallback) {
  const v = localStorage.getItem(key);
  return v === null ? fallback : v;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* Woerterbuch je Profil */
function dictKey(userId) { return "ds_dictionary_" + userId; }
function getDictionary() {
  try { return JSON.parse(localStorage.getItem(dictKey(state.userId)) || "[]"); }
  catch { return []; }
}
function setDictionary(arr) {
  localStorage.setItem(dictKey(state.userId), JSON.stringify(arr));
}

/* ---------------- IndexedDB ---------------- */

let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("diktierstudio", 3);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains("transcripts")) {
        const s = d.createObjectStore("transcripts", { keyPath: "id" });
        s.createIndex("createdAt", "createdAt");
        s.createIndex("folderId", "folderId");
      }
      if (!d.objectStoreNames.contains("folders"))   d.createObjectStore("folders", { keyPath: "id" });
      if (!d.objectStoreNames.contains("users"))     d.createObjectStore("users", { keyPath: "id" });
      if (!d.objectStoreNames.contains("tags"))      d.createObjectStore("tags", { keyPath: "id" });
      if (!d.objectStoreNames.contains("templates")) d.createObjectStore("templates", { keyPath: "id" });
      if (!d.objectStoreNames.contains("audio"))     d.createObjectStore("audio", { keyPath: "id" });
    };
    req.onsuccess = () => { db = req.result; resolve(db); };
    req.onerror = () => reject(req.error);
  });
}

function idb(store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    const out = fn(os);
    tx.oncomplete = () => resolve(out && out.result !== undefined ? out.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}

function idbGetAll(store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

const saveTranscript   = (t)  => idb("transcripts", "readwrite", (s) => s.put(t));
const deleteTranscript = (id) => idb("transcripts", "readwrite", (s) => s.delete(id));
const saveFolder       = (f)  => idb("folders", "readwrite", (s) => s.put(f));
const deleteFolder     = (id) => idb("folders", "readwrite", (s) => s.delete(id));
const saveUser         = (u)  => idb("users", "readwrite", (s) => s.put(u));
const deleteUser       = (id) => idb("users", "readwrite", (s) => s.delete(id));
const saveTag          = (t)  => idb("tags", "readwrite", (s) => s.put(t));
const deleteTag        = (id) => idb("tags", "readwrite", (s) => s.delete(id));
const saveTemplate     = (t)  => idb("templates", "readwrite", (s) => s.put(t));
const deleteTemplate   = (id) => idb("templates", "readwrite", (s) => s.delete(id));
const saveAudio        = (a)  => idb("audio", "readwrite", (s) => s.put(a));
const deleteAudio      = (id) => idb("audio", "readwrite", (s) => s.delete(id));

function getAudio(id) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction("audio", "readonly");
      const rq = tx.objectStore("audio").get(id);
      rq.onsuccess = () => resolve(rq.result || null);
      rq.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

/* Objekt-URLs der Audio-Player verwalten, damit kein Speicher leckt */
const audioUrls = { res: null, det: null };

async function loadAudioInto(el, transcriptId, slot) {
  if (audioUrls[slot]) { URL.revokeObjectURL(audioUrls[slot]); audioUrls[slot] = null; }
  el.pause?.();
  const a = transcriptId ? await getAudio(transcriptId) : null;
  if (a && a.blob) {
    const url = URL.createObjectURL(a.blob);
    audioUrls[slot] = url;
    el.src = url;
    el.hidden = false;
  } else {
    el.removeAttribute("src");
    el.hidden = true;
  }
}

/* ---------------- API: Transkription (OpenAI oder Gemini) ---------------- */

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(new Error("Audiodaten konnten nicht gelesen werden."));
    r.readAsDataURL(blob);
  });
}

async function transcribeAudio(blob, mimeType) {
  const provider = getSetting(LS_KEYS.provStt, "openai");
  if (provider === "gemini") return transcribeGemini(blob, mimeType, state.multiSpeaker);
  return state.multiSpeaker
    ? transcribeOpenAIDiarize(blob, mimeType)
    : transcribeOpenAI(blob, mimeType);
}

/** Mehrere Sprecher via gpt-4o-transcribe-diarize: liefert Segmente mit Sprecherlabels (A, B, C, …). */
async function transcribeOpenAIDiarize(blob, mimeType) {
  const key = localStorage.getItem(LS_KEYS.openai);
  if (!key) throw new Error("Kein OpenAI-Key hinterlegt. Bitte in den Einstellungen eintragen.");

  const lang = getSetting(LS_KEYS.lang, "de");
  const ext = mimeType.includes("mp4") ? "m4a" : mimeType.includes("ogg") ? "ogg" : "webm";
  const fd = new FormData();
  fd.append("file", new File([blob], "gespraech." + ext, { type: mimeType }));
  fd.append("model", "gpt-4o-transcribe-diarize");
  fd.append("response_format", "diarized_json");
  fd.append("chunking_strategy", "auto");
  fd.append("language", lang);
  // Hinweis: Der prompt-Parameter (Woerterbuch) wird von diesem Modell derzeit nicht unterstuetzt.

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { "Authorization": "Bearer " + key },
    body: fd
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("Sprecher-Transkription fehlgeschlagen: " + msg);
  }

  const data = await res.json();
  const segments = Array.isArray(data.segments) ? data.segments : [];

  if (segments.length) {
    // Aufeinanderfolgende Segmente desselben Sprechers zusammenfassen
    const lines = [];
    let curSpeaker = null;
    let curText = "";
    for (const s of segments) {
      const sp = (s.speaker || "?").toString();
      const tx = (s.text || "").trim();
      if (!tx) continue;
      if (sp === curSpeaker) {
        curText += " " + tx;
      } else {
        if (curSpeaker !== null) lines.push(curSpeaker + ": " + curText.trim());
        curSpeaker = sp;
        curText = tx;
      }
    }
    if (curSpeaker !== null) lines.push(curSpeaker + ": " + curText.trim());
    const out = lines.join("\n\n").trim();
    if (out) return out;
  }

  // Fallback: Modell hat keine Segmente geliefert, aber evtl. Text
  const text = (data.text || "").trim();
  if (!text) throw new Error("Die Sprecher-Transkription kam leer zurueck. War das Mikrofon aktiv?");
  return text;
}

async function transcribeGemini(blob, mimeType, multiSpeaker) {
  const key = localStorage.getItem(LS_KEYS.gemini);
  if (!key) throw new Error("Kein Gemini-Key hinterlegt. Bitte in den Einstellungen eintragen.");
  if (blob.size > GEMINI_MAX_AUDIO_BYTES) {
    throw new Error("Aufnahme zu gross fuer den Gemini-Direktversand (Grenze ca. 10 Minuten). Bitte kuerzer diktieren oder die Transkription in den Einstellungen auf OpenAI umstellen.");
  }

  const model = getSetting(LS_KEYS.geminiModel, "gemini-2.5-flash");
  const lang = getSetting(LS_KEYS.lang, "de");
  const dict = getDictionary();

  const instruction =
    "Transkribiere die beigefuegte Audioaufnahme wortgetreu und vollstaendig. " +
    "Sprache der Aufnahme: " + (LANG_NAMES[lang] || lang) + ". " +
    "Setze korrekte Interpunktion und Gross-/Kleinschreibung." +
    (multiSpeaker
      ? " Es sprechen mehrere Personen: Unterscheide die Sprecher und stelle jedem Redebeitrag das Label des Sprechers voran ('Sprecher 1:', 'Sprecher 2:', ...), jeder Sprecherwechsel beginnt in einer neuen Zeile."
      : "") +
    (dict.length ? " Beachte diese korrekten Schreibweisen von Fachbegriffen und Namen: " + dict.join(", ") + "." : "") +
    " Gib AUSSCHLIESSLICH den transkribierten Text aus, ohne Kommentare, ohne Einleitung, ohne Anfuehrungszeichen.";

  const b64 = await blobToBase64(blob);

  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{
        parts: [
          { inline_data: { mime_type: mimeType.split(";")[0], data: b64 } },
          { text: instruction }
        ]
      }]
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("Transkription fehlgeschlagen (Gemini): " + msg);
  }

  const data = await res.json();
  const text = ((data.candidates?.[0]?.content?.parts) || [])
    .map((p) => p.text || "")
    .join("")
    .trim();
  if (!text) throw new Error("Die Gemini-Transkription kam leer zurueck. War das Mikrofon aktiv?");
  return text;
}

async function transcribeOpenAI(blob, mimeType) {
  const key = localStorage.getItem(LS_KEYS.openai);
  if (!key) throw new Error("Kein OpenAI-Key hinterlegt. Bitte in den Einstellungen eintragen.");

  const model = getSetting(LS_KEYS.stt, "gpt-4o-transcribe");
  const lang = getSetting(LS_KEYS.lang, "de");
  const dict = getDictionary();

  const ext = mimeType.includes("mp4") ? "m4a" : mimeType.includes("ogg") ? "ogg" : "webm";
  const fd = new FormData();
  fd.append("file", new File([blob], "diktat." + ext, { type: mimeType }));
  fd.append("model", model);
  fd.append("language", lang);
  if (dict.length) {
    fd.append("prompt", "Wichtige Begriffe und Namen: " + dict.join(", "));
  }

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { "Authorization": "Bearer " + key },
    body: fd
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("Transkription fehlgeschlagen: " + msg);
  }

  const data = await res.json();
  const text = (data.text || "").trim();
  if (!text) throw new Error("Die Transkription kam leer zurueck. War das Mikrofon aktiv?");
  return text;
}

/* ---------------- API: Aufbereitung / Zusammenfassung (Claude oder Gemini) ---------------- */

async function llmCall(systemPrompt, userText, maxTokens = 4000) {
  const provider = getSetting(LS_KEYS.provLlm, "claude");
  if (provider === "gemini") return geminiTextCall(systemPrompt, userText, maxTokens);
  return claudeCall(systemPrompt, userText, maxTokens);
}

async function geminiTextCall(systemPrompt, userText, maxTokens = 4000) {
  const key = localStorage.getItem(LS_KEYS.gemini);
  if (!key) throw new Error("Kein Gemini-Key hinterlegt. Bitte in den Einstellungen eintragen.");

  const model = getSetting(LS_KEYS.geminiModel, "gemini-2.5-flash");

  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: [{ parts: [{ text: userText }] }],
      generationConfig: { maxOutputTokens: maxTokens }
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("KI-Aufbereitung fehlgeschlagen (Gemini): " + msg);
  }

  const data = await res.json();
  const text = ((data.candidates?.[0]?.content?.parts) || [])
    .map((p) => p.text || "")
    .join("\n")
    .trim();
  if (!text) throw new Error("Die Gemini-Antwort kam leer zurueck.");
  return text;
}

async function claudeCall(systemPrompt, userText, maxTokens = 4000) {
  const key = localStorage.getItem(LS_KEYS.anthropic);
  if (!key) throw new Error("Kein Anthropic-Key hinterlegt. Bitte in den Einstellungen eintragen.");

  const model = getSetting(LS_KEYS.llm, "claude-haiku-4-5");

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true"
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      system: systemPrompt,
      messages: [{ role: "user", content: userText }]
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err?.error?.message || ("HTTP " + res.status);
    throw new Error("KI-Aufbereitung fehlgeschlagen: " + msg);
  }

  const data = await res.json();
  return (data.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function parseJsonLoose(text) {
  let t = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start >= 0 && end > start) t = t.slice(start, end + 1);
  return JSON.parse(t);
}

/** Aufbereitung + ggf. Titel. Eigener Titel des Nutzers hat Vorrang. */
async function cleanupTranscript(rawText, styleId, customTitle, multiSpeaker) {
  const dict = getDictionary();
  const dictHint = dict.length
    ? " Beachte diese korrekten Schreibweisen von Fachbegriffen und Namen: " + dict.join(", ") + "."
    : "";
  const speakerHint = multiSpeaker
    ? " Der Text ist ein Gespraech mehrerer Sprecher; jeder Redebeitrag beginnt mit einem Sprecherlabel (z. B. 'A:' oder 'Sprecher 1:'). Behalte diese Labels und die Zuordnung der Redebeitraege EXAKT bei und bereinige nur den gesprochenen Text dahinter."
    : "";

  if (styleId === "raw") {
    if (customTitle) return { cleanText: rawText, title: customTitle };
    const sys = "Du erstellst nur einen sehr kurzen Titel (maximal 6 Woerter, gleiche Sprache wie der Text) fuer das folgende Diktat. Antworte AUSSCHLIESSLICH mit JSON im Format {\"titel\":\"...\"} ohne weitere Zeichen.";
    try {
      const out = parseJsonLoose(await llmCall(sys, rawText.slice(0, 4000), 200));
      return { cleanText: rawText, title: out.titel || "Diktat" };
    } catch {
      return { cleanText: rawText, title: "Diktat" };
    }
  }

  const base =
    "Du bist ein praeziser Diktat-Editor. Aufgabe: " + STYLE_PROMPTS[styleId] + dictHint + speakerHint +
    " Erfinde nichts hinzu und lasse keine inhaltliche Information weg. Die Sprache des Textes bleibt unveraendert.";

  const sys = customTitle
    ? base + " Antworte AUSSCHLIESSLICH mit JSON im Format {\"text\":\"...\"} ohne weitere Zeichen davor oder danach."
    : base + " Erstelle zusaetzlich einen sehr kurzen Titel (maximal 6 Woerter, gleiche Sprache)." +
      " Antworte AUSSCHLIESSLICH mit JSON im Format {\"titel\":\"...\",\"text\":\"...\"} ohne weitere Zeichen davor oder danach.";

  const raw = await llmCall(sys, rawText, 6000);
  try {
    const out = parseJsonLoose(raw);
    if (!out.text) throw new Error("leer");
    return {
      cleanText: out.text.trim(),
      title: customTitle || (out.titel || "Diktat").trim()
    };
  } catch {
    // Fallback: Antwort war kein sauberes JSON – dann als Text uebernehmen
    return { cleanText: raw, title: customTitle || "Diktat" };
  }
}

/**
 * Zusammenfassung. choice = { type: "short" | "long" | "tpl", tpl?: {name, prompt} }
 * Notizen des Diktats werden als Kontext mitgegeben.
 */
async function summarizeTranscript(t, choice) {
  let sys;
  if (choice.type === "tpl") {
    sys = choice.tpl.prompt +
      "\n\nHinweise: Antworte in der Sprache des Textes. Falls Notizen des Autors mitgeliefert werden, beruecksichtige sie als Kontext. Keine Meta-Kommentare.";
  } else if (choice.type === "long") {
    sys = "Fasse den folgenden Text ausfuehrlich und strukturiert zusammen: zuerst 2-3 Saetze Kernaussage, danach die wichtigsten Punkte als kurze Liste mit Spiegelstrichen. Gleiche Sprache wie der Text. Falls Notizen des Autors mitgeliefert werden, beruecksichtige sie als Kontext. Keine Einleitung, keine Meta-Kommentare.";
  } else {
    sys = "Fasse den folgenden Text in 3 bis 5 praegnanten Saetzen zusammen. Gleiche Sprache wie der Text. Falls Notizen des Autors mitgeliefert werden, beruecksichtige sie als Kontext. Keine Einleitung, keine Meta-Kommentare.";
  }

  const content =
    (t.notes && t.notes.trim()
      ? "Notizen des Autors (Kontext, nicht Teil des Diktats):\n" + t.notes.trim() + "\n\n---\n\n"
      : "") +
    "Text des Diktats:\n" + (t.cleanText || t.rawText);

  return await llmCall(sys, content, 2500);
}

function summaryLabel(type) {
  if (type === "short") return "Kurze Zusammenfassung";
  if (type === "long") return "Ausfuehrliche Zusammenfassung";
  return type ? 'Zusammenfassung: "' + type + '"' : "Zusammenfassung";
}

/* ---------------- App-Zustand ---------------- */

const state = {
  userId: null,
  isAdmin: false,
  currentStyle: getSetting(LS_KEYS.style, "clean"),
  current: null,
  detail: null,
  resTab: "clean",
  detTab: "clean",
  activeFolder: "all",
  search: "",
  draftTagIds: [],
  multiSpeaker: false
};

let cacheUsers = [];
let cacheTranscripts = [];   // nur aktueller Nutzer
let cacheFolders = [];       // nur aktueller Nutzer
let cacheTags = [];          // nur aktueller Nutzer
let cacheTemplates = [];     // nur aktueller Nutzer

async function reloadCaches() {
  const [allT, allF, allTags, allTpl] = await Promise.all([
    idbGetAll("transcripts"), idbGetAll("folders"), idbGetAll("tags"), idbGetAll("templates")
  ]);
  cacheTranscripts = allT.filter((t) => t.userId === state.userId).sort((a, b) => b.createdAt - a.createdAt);
  cacheFolders = allF.filter((f) => f.userId === state.userId).sort((a, b) => a.name.localeCompare(b.name, "de"));
  cacheTags = allTags.filter((t) => t.userId === state.userId).sort((a, b) => a.name.localeCompare(b.name, "de"));
  cacheTemplates = allTpl.filter((t) => t.userId === state.userId).sort((a, b) => a.name.localeCompare(b.name, "de"));
}

function tagById(id) { return cacheTags.find((t) => t.id === id); }

/* ---------------- Profile ---------------- */

async function loadUsers() {
  cacheUsers = (await idbGetAll("users")).sort((a, b) => (b.isAdmin ? 1 : 0) - (a.isAdmin ? 1 : 0) || a.name.localeCompare(b.name, "de"));
}

async function migrateLegacyDataTo(userId) {
  // Bestandsdaten aus v1 (ohne userId) dem Admin-Profil zuordnen
  const allT = await idbGetAll("transcripts");
  for (const t of allT) {
    if (!t.userId) {
      t.userId = userId;
      if (!Array.isArray(t.tagIds)) t.tagIds = [];
      if (typeof t.notes !== "string") t.notes = "";
      await saveTranscript(t);
    }
  }
  const allF = await idbGetAll("folders");
  for (const f of allF) {
    if (!f.userId) { f.userId = userId; await saveFolder(f); }
  }
  const legacyDict = localStorage.getItem(LS_KEYS.dictLegacy);
  if (legacyDict) {
    localStorage.setItem(dictKey(userId), legacyDict);
    localStorage.removeItem(LS_KEYS.dictLegacy);
  }
}

function showProfileScreen() {
  if (rec.active) stopRecording(true);
  const scr = $("profile-screen");
  const grid = $("profile-grid");
  grid.innerHTML = "";
  scr.style.display = "flex";

  if (!cacheUsers.length) {
    $("profile-headline").textContent = "Willkommen! Lege dein Admin-Profil an.";
    $("first-run").hidden = false;
    $("profile-hint").textContent = "Das erste Profil ist automatisch der Admin und verwaltet Nutzer, API-Keys und Anbieter.";
    return;
  }

  $("profile-headline").textContent = "Wer bist du?";
  $("first-run").hidden = true;
  $("profile-hint").textContent = "Jedes Profil sieht nur seine eigenen Diktate, Ordner und Tags. Kein Passwortschutz \u2013 wer das Geraet bedient, kann jedes Profil oeffnen.";

  cacheUsers.forEach((u) => {
    const card = document.createElement("button");
    card.className = "profile-card";
    const av = document.createElement("div");
    av.className = "avatar";
    av.textContent = (u.name || "?").trim().charAt(0).toUpperCase();
    const nm = document.createElement("span");
    nm.className = "pname";
    nm.textContent = u.name;
    card.appendChild(av);
    card.appendChild(nm);
    if (u.isAdmin) {
      const b = document.createElement("span");
      b.className = "badge-admin";
      b.textContent = "Admin";
      card.appendChild(b);
    }
    card.onclick = () => selectUser(u);
    grid.appendChild(card);
  });
}

async function selectUser(u) {
  state.userId = u.id;
  state.isAdmin = !!u.isAdmin;
  state.activeFolder = "all";
  state.search = "";
  state.draftTagIds = [];
  $("search").value = "";
  $("profile-screen").style.display = "none";

  document.querySelectorAll(".admin-only").forEach((el) => { el.style.display = state.isAdmin ? "" : "none"; });
  $("current-profile-label").textContent = u.name + (u.isAdmin ? " (Admin)" : "");

  await reloadCaches();
  refreshSettingsForUser();
  renderStyleChips();
  renderDictTags();
  resetDictateView();
  closeDetailSilent();
  renderFolderRow();
  renderList();
  refreshStats();
  switchView("dictate");
}

async function firstRunCreateAdmin() {
  const name = $("first-run-name").value.trim();
  if (!name) { toast("Bitte einen Namen eingeben.", true); return; }
  const admin = { id: uid(), name, isAdmin: true, createdAt: Date.now() };
  await saveUser(admin);
  await migrateLegacyDataTo(admin.id);
  await loadUsers();
  toast("Admin-Profil angelegt.");
  selectUser(admin);
}

/* ---------------- Ansichten ---------------- */

function switchView(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  $("view-" + name).classList.add("active");
  document.querySelectorAll("nav.tabbar button[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === name);
  });
  if (name === "library") refreshLibrary();
  if (name === "stats") refreshStats();
  window.scrollTo(0, 0);
}

/* ---------------- Aufnahme ---------------- */

const rec = {
  stream: null, recorder: null, chunks: [],
  audioCtx: null, analyser: null, raf: null,
  timerInt: null, accumMs: 0, lastStart: 0, paused: false,
  active: false, cancelled: false, mimeType: "", canPause: false
};

const ORB_ICONS = {
  idle:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
  rec:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="9" y1="5" x2="9" y2="19"/><line x1="15" y1="5" x2="15" y2="19"/></svg>',
  pausd: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><polygon points="8,5 19,12 8,19"/></svg>'
};

function setOrbIcon(mode) {
  $("orb").innerHTML = ORB_ICONS[mode] || ORB_ICONS.idle;
}

function recElapsedSec() {
  const live = rec.paused ? 0 : (Date.now() - rec.lastStart);
  return Math.floor((rec.accumMs + live) / 1000);
}

function pickMimeType() {
  const candidates = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
  for (const c of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(c)) return c;
  }
  return "";
}

async function startRecording() {
  if (rec.active) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    toast("Dieses Geraet/Browser unterstuetzt keine Mikrofonaufnahme.", true);
    return;
  }

  const provStt = getSetting(LS_KEYS.provStt, "openai");
  const provLlm = getSetting(LS_KEYS.provLlm, "claude");
  const missing = [];
  if (provStt === "openai" && !localStorage.getItem(LS_KEYS.openai)) missing.push("OpenAI");
  if (provLlm === "claude" && !localStorage.getItem(LS_KEYS.anthropic)) missing.push("Anthropic");
  if ((provStt === "gemini" || provLlm === "gemini") && !localStorage.getItem(LS_KEYS.gemini)) missing.push("Gemini");
  if (missing.length) {
    toast("Es fehlen folgende API-Keys (Admin traegt sie in den Einstellungen ein): " + missing.join(", ") + ".", true);
    switchView("settings");
    return;
  }

  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true
    }});
  } catch {
    toast("Mikrofonzugriff verweigert. Bitte in den Browser-/iOS-Einstellungen erlauben.", true);
    return;
  }

  rec.mimeType = pickMimeType();
  try {
    rec.recorder = rec.mimeType
      ? new MediaRecorder(rec.stream, { mimeType: rec.mimeType })
      : new MediaRecorder(rec.stream);
  } catch {
    rec.recorder = new MediaRecorder(rec.stream);
  }
  rec.mimeType = rec.recorder.mimeType || rec.mimeType || "audio/webm";

  rec.chunks = [];
  rec.cancelled = false;
  rec.recorder.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  rec.recorder.onstop = onRecordingStopped;
  rec.recorder.start(1000);

  try {
    rec.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = rec.audioCtx.createMediaStreamSource(rec.stream);
    rec.analyser = rec.audioCtx.createAnalyser();
    rec.analyser.fftSize = 256;
    src.connect(rec.analyser);
    drawWaveform();
  } catch { /* Wellenform ist optional */ }

  rec.active = true;
  rec.paused = false;
  rec.accumMs = 0;
  rec.lastStart = Date.now();
  rec.canPause = !!(rec.recorder && typeof rec.recorder.pause === "function");
  $("timer").textContent = "00:00";
  $("timer").classList.remove("warn");
  $("orb").classList.add("recording");
  $("orb").classList.remove("paused");
  setOrbIcon("rec");
  $("rec-actions").hidden = false;

  $("rec-hint").textContent = rec.canPause
    ? "Aufnahme laeuft. Kreis antippen = Pause. Beenden mit Fertig. Titel, Tags und Notizen kannst du waehrenddessen ausfuellen."
    : "Aufnahme laeuft (Pause wird von diesem Browser nicht unterstuetzt). Beenden mit Fertig.";

  rec.timerInt = setInterval(() => {
    const sec = recElapsedSec();
    $("timer").textContent = fmtTime(sec);
    if (sec >= WARN_REC_SECONDS) {
      $("timer").classList.add("warn");
      $("rec-hint").textContent = "Achtung: Bei 20 Minuten stoppt die Aufnahme automatisch.";
    }
    if (sec >= MAX_REC_SECONDS) stopRecording(false);
  }, 250);
}

function togglePause() {
  if (!rec.active || !rec.recorder || !rec.canPause) return;
  try {
    if (!rec.paused) {
      rec.recorder.pause();
      rec.accumMs += Date.now() - rec.lastStart;
      rec.paused = true;
      cancelAnimationFrame(rec.raf);
      const canvas = $("waveform");
      canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
      $("orb").classList.remove("recording");
      $("orb").classList.add("paused");
      setOrbIcon("pausd");
      $("rec-hint").textContent = "Pausiert. Kreis antippen = weiter aufnehmen. Beenden mit Fertig.";
    } else {
      rec.recorder.resume();
      rec.lastStart = Date.now();
      rec.paused = false;
      if (rec.analyser) drawWaveform();
      $("orb").classList.add("recording");
      $("orb").classList.remove("paused");
      setOrbIcon("rec");
      $("rec-hint").textContent = "Aufnahme laeuft weiter. Kreis antippen = Pause. Beenden mit Fertig.";
    }
  } catch {
    toast("Pause wird von diesem Browser leider nicht zuverlaessig unterstuetzt.", true);
  }
}

function drawWaveform() {
  const canvas = $("waveform");
  const ctx = canvas.getContext("2d");
  const data = new Uint8Array(rec.analyser.frequencyBinCount);

  const grad = ctx.createLinearGradient(0, 0, canvas.width, 0);
  grad.addColorStop(0, "#4f7cff");
  grad.addColorStop(1, "#8b5cf6");

  const loop = () => {
    if (!rec.active || rec.paused) { return; }
    rec.raf = requestAnimationFrame(loop);
    rec.analyser.getByteFrequencyData(data);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = grad;
    const bars = 48;
    const step = Math.floor(data.length / bars);
    const bw = canvas.width / bars;
    for (let i = 0; i < bars; i++) {
      const v = data[i * step] / 255;
      const h = Math.max(4, v * canvas.height * 0.9);
      const x = i * bw + bw * 0.22;
      const y = (canvas.height - h) / 2;
      ctx.beginPath();
      if (ctx.roundRect) { ctx.roundRect(x, y, bw * 0.56, h, 4); } else { ctx.rect(x, y, bw * 0.56, h); }
      ctx.fill();
    }
  };
  loop();
}

function stopRecording(cancel) {
  if (!rec.active) return;
  rec.cancelled = !!cancel;
  if (!rec.paused) rec.accumMs += Date.now() - rec.lastStart;
  rec.active = false;
  rec.paused = false;
  clearInterval(rec.timerInt);
  cancelAnimationFrame(rec.raf);
  try { rec.recorder.stop(); } catch { /* bereits gestoppt */ }
  rec.stream.getTracks().forEach((t) => t.stop());
  if (rec.audioCtx) { rec.audioCtx.close().catch(() => {}); rec.audioCtx = null; }
  const canvas = $("waveform");
  canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height);
  $("orb").classList.remove("recording");
  $("orb").classList.remove("paused");
  setOrbIcon("idle");
  $("rec-actions").hidden = true;
  $("rec-hint").textContent = "Tippe auf den Kreis zum Starten. Waehrend der Aufnahme pausiert der Kreis und setzt fort; beendet wird mit Fertig. Am PC spiegelt die Leertaste den Kreis.";
}

async function onRecordingStopped() {
  if (rec.cancelled) { toast("Aufnahme verworfen."); return; }
  const blob = new Blob(rec.chunks, { type: rec.mimeType });
  if (!blob.size) { toast("Keine Audiodaten aufgenommen.", true); return; }

  const durationSec = Math.max(1, Math.round(rec.accumMs / 1000));
  const customTitle = $("dict-title").value.trim();
  const notes = $("dict-notes").value.trim();
  const tagIds = state.draftTagIds.slice();
  const multiSpeaker = state.multiSpeaker;

  $("dictate-idle").hidden = true;
  $("dictate-result").hidden = true;
  $("dictate-processing").hidden = false;
  $("processing-label").textContent = multiSpeaker ? "Transkription mit Sprecher-Trennung laeuft …" : "Transkription laeuft …";

  try {
    const rawText = await transcribeAudio(blob, rec.mimeType);
    const styleId = state.currentStyle;
    $("processing-label").textContent = styleId === "raw"
      ? (customTitle ? "Wird gespeichert …" : "Titel wird erstellt …")
      : "KI bereitet den Text auf …";
    const { cleanText, title } = await cleanupTranscript(rawText, styleId, customTitle, multiSpeaker);

    const t = {
      id: uid(),
      userId: state.userId,
      createdAt: Date.now(),
      duration: durationSec,
      rawText,
      cleanText,
      title,
      style: styleId,
      folderId: null,
      tagIds,
      notes,
      multiSpeaker,
      summary: null,
      summaryType: null,
      words: wordCount(cleanText)
    };
    await saveTranscript(t);
    try { await saveAudio({ id: t.id, blob, mimeType: rec.mimeType, createdAt: t.createdAt }); }
    catch { /* Audio-Speicherung ist optional, Transkript hat Vorrang */ }
    state.current = t;
    state.resTab = "clean";

    // Entwurfsfelder zuruecksetzen
    $("dict-title").value = "";
    $("dict-notes").value = "";
    state.draftTagIds = [];
    state.multiSpeaker = false;
    updateMultiSpeakerToggle();
    renderDictTags();

    await reloadCaches();
    showNewResult(t);
    renderFolderRow();
    renderList();
    refreshStats();
  } catch (err) {
    toast(err.message || "Verarbeitung fehlgeschlagen.", true);
    $("dictate-processing").hidden = true;
    $("dictate-idle").hidden = false;
  }
}

/* ---------------- Diktat: Ergebnis-Ansicht ---------------- */

function styleLabel(id) {
  return (STYLES.find((s) => s.id === id) || {}).label || id;
}

function renderTagChipsInto(el, tagIds, mini) {
  el.innerHTML = "";
  (tagIds || []).forEach((id) => {
    const tag = tagById(id);
    if (!tag) return;
    const chip = document.createElement("span");
    chip.className = mini ? "tag-mini" : "tag-chip";
    chip.style.background = tag.color + "22";
    chip.style.borderColor = tag.color + "55";
    chip.style.color = tag.color;
    const dot = document.createElement("span");
    dot.className = "tdot";
    dot.style.background = tag.color;
    chip.appendChild(dot);
    chip.appendChild(document.createTextNode(tag.name));
    el.appendChild(chip);
  });
}

function updateMultiSpeakerToggle() {
  const b = $("multi-speaker-toggle");
  b.classList.toggle("active", state.multiSpeaker);
  b.setAttribute("aria-pressed", state.multiSpeaker ? "true" : "false");
}

function resActiveText() {
  const t = state.current;
  if (!t) return "";
  if (state.resTab === "raw") return t.rawText || "";
  if (state.resTab === "notes") return t.notes || "";
  return t.cleanText || "";
}

function renderResTabs() {
  const t = state.current;
  $("seg-clean").classList.toggle("active", state.resTab === "clean");
  $("seg-raw").classList.toggle("active", state.resTab === "raw");
  $("seg-notes").classList.toggle("active", state.resTab === "notes");
  if (state.resTab === "notes") {
    $("res-text").textContent = (t.notes && t.notes.trim()) ? t.notes : "Keine Notizen hinterlegt.";
  } else {
    $("res-text").textContent = state.resTab === "raw" ? t.rawText : t.cleanText;
  }
}

function showNewResult(t) {
  $("dictate-processing").hidden = true;
  $("dictate-idle").hidden = true;
  $("dictate-result").hidden = false;
  state.resTab = "clean";
  $("res-title").textContent = t.title;
  $("res-meta").textContent =
    fmtDate(t.createdAt) + " · " + fmtTime(t.duration) + " · " + t.words + " Woerter · Stil: " + styleLabel(t.style) +
    (t.multiSpeaker ? " · Gespraech (mehrere Sprecher)" : "");
  renderTagChipsInto($("res-tags"), t.tagIds, false);
  renderResTabs();
  loadAudioInto($("res-audio"), t.id, "res");
}

function resetDictateView() {
  state.current = null;
  $("dictate-result").hidden = true;
  $("dictate-processing").hidden = true;
  $("dictate-idle").hidden = false;
}

/* ---------------- Diktat: Tag-Zeile ---------------- */

function renderDictTags() {
  const row = $("dict-tag-row");
  row.innerHTML = "";
  cacheTags.forEach((tag) => {
    const sel = state.draftTagIds.includes(tag.id);
    const chip = document.createElement("button");
    chip.className = "tag-chip";
    chip.type = "button";
    if (sel) {
      chip.style.background = tag.color + "33";
      chip.style.borderColor = tag.color;
      chip.style.color = "#fff";
    } else {
      chip.style.color = tag.color;
    }
    const dot = document.createElement("span");
    dot.className = "tdot";
    dot.style.background = tag.color;
    chip.appendChild(dot);
    chip.appendChild(document.createTextNode(tag.name));
    chip.onclick = () => {
      const i = state.draftTagIds.indexOf(tag.id);
      if (i >= 0) state.draftTagIds.splice(i, 1); else state.draftTagIds.push(tag.id);
      renderDictTags();
    };
    row.appendChild(chip);
  });

  const add = document.createElement("button");
  add.className = "tag-chip add";
  add.type = "button";
  add.textContent = "+ Neuer Tag";
  add.onclick = async () => {
    const created = await tagEditor(null);
    if (created) {
      state.draftTagIds.push(created.id);
      await reloadCaches();
      renderDictTags();
    }
  };
  row.appendChild(add);
}

/* ---------------- Modale Dialoge ---------------- */

/**
 * Generischer Dialog.
 * opts: { title, text, fields:[{key,label,type:'text'|'textarea'|'color',value,placeholder}],
 *         options:[{label,value}], confirmLabel, danger }
 * Rueckgabe: options -> gewaehlter value | fields -> Objekt {key:wert} | sonst true | Abbruch -> null
 */
function modal(opts) {
  return new Promise((resolve) => {
    const root = $("modal-root");
    const back = document.createElement("div");
    back.className = "modal-backdrop";
    const m = document.createElement("div");
    m.className = "modal";

    let html = "<h3>" + escapeHtml(opts.title) + "</h3>";
    if (opts.text) html += "<p>" + escapeHtml(opts.text) + "</p>";
    m.innerHTML = html;

    const inputs = {};
    (opts.fields || []).forEach((f) => {
      if (f.label) {
        const lb = document.createElement("span");
        lb.className = "fld-label";
        lb.textContent = f.label;
        m.appendChild(lb);
      }
      if (f.type === "textarea") {
        const ta = document.createElement("textarea");
        ta.value = f.value || "";
        ta.placeholder = f.placeholder || "";
        m.appendChild(ta);
        inputs[f.key] = () => ta.value.trim();
      } else if (f.type === "color") {
        const wrap = document.createElement("div");
        wrap.className = "color-swatches";
        let selected = f.value || TAG_COLORS[0];
        TAG_COLORS.forEach((c) => {
          const sw = document.createElement("button");
          sw.type = "button";
          sw.className = "swatch" + (c === selected ? " sel" : "");
          sw.style.background = c;
          sw.setAttribute("aria-label", "Farbe " + c);
          sw.onclick = () => {
            selected = c;
            wrap.querySelectorAll(".swatch").forEach((x) => x.classList.remove("sel"));
            sw.classList.add("sel");
          };
          wrap.appendChild(sw);
        });
        m.appendChild(wrap);
        inputs[f.key] = () => selected;
      } else {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.value = f.value || "";
        inp.placeholder = f.placeholder || "";
        m.appendChild(inp);
        inputs[f.key] = () => inp.value.trim();
      }
    });

    if (opts.options) {
      const list = document.createElement("div");
      list.className = "opt-list";
      opts.options.forEach((o) => {
        const b = document.createElement("button");
        b.textContent = o.label;
        b.onclick = () => { close(); resolve(o.value); };
        list.appendChild(b);
      });
      m.appendChild(list);
    }

    const actions = document.createElement("div");
    actions.className = "modal-actions";
    const cancel = document.createElement("button");
    cancel.className = "btn small";
    cancel.textContent = "Abbrechen";
    cancel.onclick = () => { close(); resolve(null); };
    actions.appendChild(cancel);

    if (!opts.options) {
      const ok = document.createElement("button");
      ok.className = "btn small " + (opts.danger ? "danger" : "primary");
      ok.textContent = opts.confirmLabel || "OK";
      ok.onclick = () => {
        if (opts.fields && opts.fields.length) {
          const out = {};
          for (const f of opts.fields) out[f.key] = inputs[f.key]();
          close(); resolve(out);
        } else {
          close(); resolve(true);
        }
      };
      actions.appendChild(ok);
    }
    m.appendChild(actions);

    back.appendChild(m);
    back.onclick = (e) => { if (e.target === back) { close(); resolve(null); } };
    root.appendChild(back);
    const firstInput = m.querySelector("input, textarea");
    if (firstInput) { firstInput.focus(); }
    function close() { if (back.parentNode) root.removeChild(back); }
  });
}

/* ---------------- Tags: anlegen, auswaehlen, verwalten ---------------- */

async function tagEditor(existing) {
  const out = await modal({
    title: existing ? "Tag bearbeiten" : "Neuer Tag",
    fields: [
      { key: "name", label: "Name", type: "text", value: existing ? existing.name : "", placeholder: "z. B. Besprechung" },
      { key: "color", label: "Farbe", type: "color", value: existing ? existing.color : TAG_COLORS[0] }
    ],
    confirmLabel: existing ? "Speichern" : "Anlegen"
  });
  if (!out || !out.name) return null;
  const dupe = cacheTags.find((t) => t.name.toLowerCase() === out.name.toLowerCase() && (!existing || t.id !== existing.id));
  if (dupe) { toast("Ein Tag mit diesem Namen existiert bereits.", true); return null; }
  const tag = existing
    ? { ...existing, name: out.name, color: out.color }
    : { id: uid(), userId: state.userId, name: out.name, color: out.color };
  await saveTag(tag);
  await reloadCaches();
  return tag;
}

/** Mehrfachauswahl von Tags. Rueckgabe: Array der Tag-IDs oder null bei Abbruch. */
function tagPicker(selectedIds) {
  return new Promise((resolve) => {
    const root = $("modal-root");
    const back = document.createElement("div");
    back.className = "modal-backdrop";
    const m = document.createElement("div");
    m.className = "modal";
    m.innerHTML = "<h3>Tags zuordnen</h3>";

    const sel = new Set(selectedIds || []);
    const row = document.createElement("div");
    row.className = "tag-row";

    function renderRow() {
      row.innerHTML = "";
      cacheTags.forEach((tag) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "tag-chip";
        const active = sel.has(tag.id);
        if (active) {
          chip.style.background = tag.color + "33";
          chip.style.borderColor = tag.color;
          chip.style.color = "#fff";
        } else {
          chip.style.color = tag.color;
        }
        const dot = document.createElement("span");
        dot.className = "tdot";
        dot.style.background = tag.color;
        chip.appendChild(dot);
        chip.appendChild(document.createTextNode(tag.name));
        chip.onclick = () => { active ? sel.delete(tag.id) : sel.add(tag.id); renderRow(); };
        row.appendChild(chip);
      });
      const add = document.createElement("button");
      add.type = "button";
      add.className = "tag-chip add";
      add.textContent = "+ Neuer Tag";
      add.onclick = async () => {
        const created = await tagEditor(null);
        if (created) { sel.add(created.id); renderRow(); }
      };
      row.appendChild(add);
    }
    renderRow();
    m.appendChild(row);

    const actions = document.createElement("div");
    actions.className = "modal-actions";

    const manage = document.createElement("button");
    manage.className = "btn small";
    manage.textContent = "Tags verwalten";
    manage.onclick = async () => { await manageTags(); renderRow(); };
    actions.appendChild(manage);

    const cancel = document.createElement("button");
    cancel.className = "btn small";
    cancel.textContent = "Abbrechen";
    cancel.onclick = () => { close(); resolve(null); };
    actions.appendChild(cancel);

    const ok = document.createElement("button");
    ok.className = "btn small primary";
    ok.textContent = "Uebernehmen";
    ok.onclick = () => { close(); resolve(Array.from(sel)); };
    actions.appendChild(ok);

    m.appendChild(actions);
    back.appendChild(m);
    back.onclick = (e) => { if (e.target === back) { close(); resolve(null); } };
    root.appendChild(back);
    function close() { if (back.parentNode) root.removeChild(back); }
  });
}

async function manageTags() {
  while (true) {
    if (!cacheTags.length) { toast("Keine Tags vorhanden."); return; }
    const choice = await modal({
      title: "Tags verwalten",
      options: cacheTags.map((t) => ({ label: t.name, value: t.id }))
    });
    if (!choice) return;
    const tag = tagById(choice);
    const action = await modal({
      title: 'Tag "' + tag.name + '"',
      options: [
        { label: "Bearbeiten (Name/Farbe)", value: "edit" },
        { label: "Loeschen (wird von allen Diktaten entfernt)", value: "delete" }
      ]
    });
    if (action === "edit") {
      await tagEditor(tag);
    } else if (action === "delete") {
      const ok = await modal({ title: "Tag loeschen?", text: 'Der Tag "' + tag.name + '" wird von allen Diktaten dieses Profils entfernt.', confirmLabel: "Loeschen", danger: true });
      if (ok) {
        for (const t of cacheTranscripts) {
          if (Array.isArray(t.tagIds) && t.tagIds.includes(tag.id)) {
            t.tagIds = t.tagIds.filter((x) => x !== tag.id);
            await saveTranscript(t);
          }
        }
        await deleteTag(tag.id);
        await reloadCaches();
        renderDictTags();
        renderList();
        if (state.detail) renderDetail();
        toast("Tag geloescht.");
      }
    } else {
      return;
    }
  }
}

/* ---------------- Bibliothek ---------------- */

async function refreshLibrary() {
  await reloadCaches();
  renderFolderRow();
  renderList();
}

function renderFolderRow() {
  const row = $("folder-row");
  row.innerHTML = "";

  const mk = (id, label, count) => {
    const b = document.createElement("button");
    b.className = "folder-chip" + (state.activeFolder === id ? " active" : "");
    b.textContent = label + (count !== undefined ? " (" + count + ")" : "");
    b.onclick = () => { state.activeFolder = id; renderFolderRow(); renderList(); };
    return b;
  };

  row.appendChild(mk("all", "Alle", cacheTranscripts.length));
  row.appendChild(mk("none", "Ohne Ordner", cacheTranscripts.filter((t) => !t.folderId).length));

  cacheFolders.forEach((f) => {
    const chip = mk(f.id, f.name, cacheTranscripts.filter((t) => t.folderId === f.id).length);
    chip.oncontextmenu = (e) => { e.preventDefault(); folderActions(f); };
    let pressTimer = null;
    chip.addEventListener("touchstart", () => { pressTimer = setTimeout(() => folderActions(f), 550); }, { passive: true });
    chip.addEventListener("touchend", () => clearTimeout(pressTimer));
    chip.addEventListener("touchmove", () => clearTimeout(pressTimer));
    row.appendChild(chip);
  });

  const add = document.createElement("button");
  add.className = "folder-chip add";
  add.textContent = "+ Neuer Ordner";
  add.onclick = createFolderFlow;
  row.appendChild(add);
}

function renderList() {
  const list = $("t-list");
  list.innerHTML = "";
  const q = state.search.trim().toLowerCase();

  let items = cacheTranscripts;
  if (state.activeFolder === "none") items = items.filter((t) => !t.folderId);
  else if (state.activeFolder !== "all") items = items.filter((t) => t.folderId === state.activeFolder);
  if (q) {
    items = items.filter((t) => {
      const tagNames = (t.tagIds || []).map((id) => (tagById(id) || {}).name || "").join(" ");
      return (t.title || "").toLowerCase().includes(q) ||
        (t.cleanText || "").toLowerCase().includes(q) ||
        (t.rawText || "").toLowerCase().includes(q) ||
        (t.notes || "").toLowerCase().includes(q) ||
        (t.summary || "").toLowerCase().includes(q) ||
        tagNames.toLowerCase().includes(q);
    });
  }

  if (!items.length) {
    const d = document.createElement("div");
    d.className = "empty";
    d.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="19" x2="12" y2="22"/></svg><br>' +
      (q ? "Keine Treffer fuer deine Suche." : "Noch keine Diktate hier. Starte dein erstes Diktat ueber den Mikrofon-Tab.");
    list.appendChild(d);
    return;
  }

  items.forEach((t) => {
    const wrap = document.createElement("div");
    wrap.className = "t-wrap";

    const b = document.createElement("button");
    b.className = "t-item";
    const folder = cacheFolders.find((f) => f.id === t.folderId);
    b.innerHTML =
      "<h3></h3><div class='preview'></div>" +
      "<div class='tag-row tag-line' style='margin-top:8px;'></div>" +
      "<div class='meta'><span>" + fmtDate(t.createdAt) + "</span><span>" + fmtTime(t.duration) + "</span><span>" +
      t.words + " Woerter</span>" +
      (folder ? "<span class='tag'>" + escapeHtml(folder.name) + "</span>" : "") +
      (t.notes ? "<span class='tag'>Notizen</span>" : "") +
      (t.summary ? "<span class='tag sum'>Zusammengefasst</span>" : "") +
      "</div>";
    b.querySelector("h3").textContent = t.title || "Diktat";
    b.querySelector(".preview").textContent = t.cleanText || t.rawText || "";
    const tagLine = b.querySelector(".tag-line");
    renderTagChipsInto(tagLine, t.tagIds, true);
    if (!(t.tagIds || []).length) tagLine.remove();
    b.onclick = () => openDetail(t.id);
    wrap.appendChild(b);

    const rn = document.createElement("button");
    rn.className = "mini-btn";
    rn.title = "Umbenennen";
    rn.setAttribute("aria-label", "Diktat umbenennen");
    rn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
    rn.onclick = async (e) => {
      e.stopPropagation();
      const out = await modal({ title: "Diktat umbenennen", fields: [{ key: "name", type: "text", value: t.title || "" }], confirmLabel: "Speichern" });
      if (!out || !out.name) return;
      t.title = out.name;
      await saveTranscript(t);
      renderList();
      toast("Umbenannt.");
    };
    wrap.appendChild(rn);

    list.appendChild(wrap);
  });
}

/* ---------------- Detail-Ansicht ---------------- */

function openDetail(id) {
  const t = cacheTranscripts.find((x) => x.id === id);
  if (!t) return;
  state.detail = t;
  state.detTab = "clean";
  $("library-list-wrap").hidden = true;
  $("library-detail").hidden = false;
  renderDetail();
  loadAudioInto($("det-audio"), t.id, "det");
  window.scrollTo(0, 0);
}

function detActiveText() {
  const t = state.detail;
  if (!t) return "";
  if (state.detTab === "raw") return t.rawText || "";
  if (state.detTab === "notes") return t.notes || "";
  return t.cleanText || "";
}

function renderDetail() {
  const t = state.detail;
  const folder = cacheFolders.find((f) => f.id === t.folderId);
  $("det-title").textContent = t.title || "Diktat";
  $("det-meta").textContent =
    fmtDate(t.createdAt) + " · " + fmtTime(t.duration) + " · " + t.words +
    " Woerter · Stil: " + styleLabel(t.style) +
    (t.multiSpeaker ? " · Gespraech (mehrere Sprecher)" : "") +
    (folder ? " · Ordner: " + folder.name : "");
  renderTagChipsInto($("det-tags"), t.tagIds, false);

  $("det-seg-clean").classList.toggle("active", state.detTab === "clean");
  $("det-seg-raw").classList.toggle("active", state.detTab === "raw");
  $("det-seg-notes").classList.toggle("active", state.detTab === "notes");
  if (state.detTab === "notes") {
    $("det-text").textContent = (t.notes && t.notes.trim()) ? t.notes : "Keine Notizen hinterlegt. Ueber 'Notizen bearbeiten' kannst du welche ergaenzen.";
  } else {
    $("det-text").textContent = state.detTab === "raw" ? t.rawText : t.cleanText;
  }

  if (t.summary) {
    $("det-summary-box").hidden = false;
    $("det-summary-label").textContent = summaryLabel(t.summaryType);
    $("det-summary").textContent = t.summary;
  } else {
    $("det-summary-box").hidden = true;
  }
}

function closeDetailSilent() {
  state.detail = null;
  loadAudioInto($("det-audio"), null, "det");
  $("library-detail").hidden = true;
  $("library-list-wrap").hidden = false;
}

function closeDetail() {
  closeDetailSilent();
  refreshLibrary();
}

/* ---------------- Aktionen: Ordner ---------------- */

async function createFolderFlow() {
  const out = await modal({ title: "Neuer Ordner", fields: [{ key: "name", type: "text", placeholder: "Ordnername" }], confirmLabel: "Anlegen" });
  if (!out || !out.name) return;
  await saveFolder({ id: uid(), userId: state.userId, name: out.name });
  toast("Ordner angelegt.");
  refreshLibrary();
}

async function folderActions(f) {
  const action = await modal({
    title: 'Ordner "' + f.name + '"',
    options: [
      { label: "Umbenennen", value: "rename" },
      { label: "Loeschen (Diktate bleiben erhalten)", value: "delete" }
    ]
  });
  if (action === "rename") {
    const out = await modal({ title: "Ordner umbenennen", fields: [{ key: "name", type: "text", value: f.name }], confirmLabel: "Speichern" });
    if (!out || !out.name) return;
    await saveFolder({ ...f, name: out.name });
    refreshLibrary();
  } else if (action === "delete") {
    const ok = await modal({ title: "Ordner loeschen?", text: "Die Diktate darin werden nicht geloescht, sondern nur aus dem Ordner entfernt.", confirmLabel: "Loeschen", danger: true });
    if (!ok) return;
    for (const t of cacheTranscripts.filter((x) => x.folderId === f.id)) {
      t.folderId = null;
      await saveTranscript(t);
    }
    await deleteFolder(f.id);
    if (state.activeFolder === f.id) state.activeFolder = "all";
    toast("Ordner geloescht.");
    refreshLibrary();
  }
}

async function moveToFolderFlow(t, afterSave) {
  const options = [
    { label: "Kein Ordner", value: "__none__" },
    ...cacheFolders.map((f) => ({ label: f.name, value: f.id })),
    { label: "+ Neuen Ordner anlegen", value: "__new__" }
  ];
  let choice = await modal({ title: "In Ordner verschieben", options });
  if (choice === null) return;
  if (choice === "__new__") {
    const out = await modal({ title: "Neuer Ordner", fields: [{ key: "name", type: "text", placeholder: "Ordnername" }], confirmLabel: "Anlegen" });
    if (!out || !out.name) return;
    const nf = { id: uid(), userId: state.userId, name: out.name };
    await saveFolder(nf);
    choice = nf.id;
  }
  t.folderId = choice === "__none__" ? null : choice;
  await saveTranscript(t);
  toast("Verschoben.");
  await refreshLibrary();
  if (afterSave) afterSave();
}

/* ---------------- Aktionen: Kopieren / Teilen / Export ---------------- */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Kopiert.");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast("Kopiert."); }
    catch { toast("Kopieren nicht moeglich.", true); }
    document.body.removeChild(ta);
  }
}

async function shareText(title, text) {
  if (navigator.share) {
    try { await navigator.share({ title, text }); } catch { /* abgebrochen */ }
  } else {
    await copyText(text);
    toast("Teilen wird hier nicht unterstuetzt – Text wurde kopiert.");
  }
}

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function exportSingle(t) {
  const tagNames = (t.tagIds || []).map((id) => (tagById(id) || {}).name).filter(Boolean).join(", ");
  const md =
    "# " + (t.title || "Diktat") + "\n\n" +
    "Datum: " + fmtDate(t.createdAt) + " · Dauer: " + fmtTime(t.duration) + " · " + t.words + " Woerter" +
    (tagNames ? " · Tags: " + tagNames : "") + "\n\n" +
    "## Aufbereiteter Text\n\n" + t.cleanText + "\n\n" +
    (t.notes && t.notes.trim() ? "## Notizen\n\n" + t.notes + "\n\n" : "") +
    (t.summary ? "## " + summaryLabel(t.summaryType) + "\n\n" + t.summary + "\n\n" : "") +
    "## Rohtranskript\n\n" + t.rawText + "\n";
  const safe = (t.title || "diktat").toLowerCase().replace(/[^a-z0-9]+/gi, "-").slice(0, 40);
  downloadFile(safe + ".md", md, "text/markdown");
}

/* ---------------- Aktionen: Zusammenfassen ---------------- */

async function summarizeFlow(t, rerender) {
  const options = [
    { label: "Kurz (3–5 Saetze)", value: { type: "short" } },
    { label: "Ausfuehrlich (Kernaussage + Punkte)", value: { type: "long" } },
    ...cacheTemplates.map((tpl) => ({ label: 'Vorlage: "' + tpl.name + '"', value: { type: "tpl", tpl } }))
  ];
  const choice = await modal({ title: "Zusammenfassen", text: t.notes && t.notes.trim() ? "Deine Notizen zum Diktat werden beruecksichtigt." : undefined, options });
  if (!choice) return;
  toast("Zusammenfassung wird erstellt …");
  try {
    const summary = await summarizeTranscript(t, choice);
    t.summary = summary;
    t.summaryType = choice.type === "tpl" ? choice.tpl.name : choice.type;
    await saveTranscript(t);
    toast("Zusammenfassung gespeichert.");
    await reloadCaches();
    const fresh = cacheTranscripts.find((x) => x.id === t.id);
    if (fresh) {
      if (state.detail && state.detail.id === t.id) state.detail = fresh;
      if (state.current && state.current.id === t.id) state.current = fresh;
    }
    renderList();
    if (rerender) rerender();
  } catch (err) {
    toast(err.message || "Zusammenfassung fehlgeschlagen.", true);
  }
}

/* ---------------- Statistik ---------------- */

async function refreshStats() {
  const all = cacheTranscripts;
  const words = all.reduce((s, t) => s + (t.words || 0), 0);
  const secs = all.reduce((s, t) => s + (t.duration || 0), 0);
  const wpm = secs > 0 ? Math.round(words / (secs / 60)) : null;

  const days = new Set(all.map((t) => new Date(t.createdAt).toDateString()));
  let streak = 0;
  const d = new Date();
  if (!days.has(d.toDateString())) d.setDate(d.getDate() - 1);
  while (days.has(d.toDateString())) { streak++; d.setDate(d.getDate() - 1); }

  $("st-words").textContent = words.toLocaleString("de-DE");
  $("st-count").textContent = all.length.toLocaleString("de-DE");
  $("st-wpm").textContent = wpm === null ? "–" : wpm.toLocaleString("de-DE");
  $("st-streak").textContent = streak;

  let note = "";
  if (words >= 12000) note = "Das entspricht bereits dem Umfang einer laengeren Kurzgeschichte.";
  else if (words >= 3000) note = "Das entspricht etwa dem Umfang mehrerer Zeitungsartikel.";
  else if (words >= 500) note = "Das entspricht etwa dem Umfang einer ausfuehrlichen E-Mail-Serie.";
  else if (words > 0) note = "Guter Start – die Serie waechst mit jedem Diktat-Tag.";
  else note = "Noch keine Daten. Starte dein erstes Diktat.";
  $("st-note").textContent = note;
}

/* ---------------- Export / Import (Backup) ---------------- */

async function exportUserBackup() {
  const user = cacheUsers.find((u) => u.id === state.userId);
  const payload = {
    app: "diktierstudio",
    version: 2,
    scope: "user",
    exportedAt: new Date().toISOString(),
    profileName: user ? user.name : "",
    transcripts: cacheTranscripts,
    folders: cacheFolders,
    tags: cacheTags,
    templates: cacheTemplates,
    dictionary: getDictionary()
  };
  const date = new Date().toISOString().slice(0, 10);
  downloadFile("diktierstudio-profil-" + date + ".json", JSON.stringify(payload, null, 2), "application/json");
  toast("Profil-Backup exportiert (" + cacheTranscripts.length + " Diktate).");
}

async function exportFullBackup() {
  const [allT, allF, allTags, allTpl] = await Promise.all([
    idbGetAll("transcripts"), idbGetAll("folders"), idbGetAll("tags"), idbGetAll("templates")
  ]);
  const dictionaries = {};
  cacheUsers.forEach((u) => {
    try { dictionaries[u.id] = JSON.parse(localStorage.getItem(dictKey(u.id)) || "[]"); }
    catch { dictionaries[u.id] = []; }
  });
  const payload = {
    app: "diktierstudio",
    version: 2,
    scope: "all",
    exportedAt: new Date().toISOString(),
    users: cacheUsers,
    transcripts: allT,
    folders: allF,
    tags: allTags,
    templates: allTpl,
    dictionaries
  };
  const date = new Date().toISOString().slice(0, 10);
  downloadFile("diktierstudio-gesamt-" + date + ".json", JSON.stringify(payload, null, 2), "application/json");
  toast("Gesamt-Backup exportiert (" + allT.length + " Diktate, " + cacheUsers.length + " Profile).");
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { toast("Datei konnte nicht gelesen werden.", true); return; }
  if (data.app !== "diktierstudio" || !Array.isArray(data.transcripts)) {
    toast("Das ist keine gueltige Diktierstudio-Backup-Datei.", true);
    return;
  }

  const existingT = new Set((await idbGetAll("transcripts")).map((t) => t.id));
  const existingF = new Set((await idbGetAll("folders")).map((f) => f.id));
  const existingTag = new Set((await idbGetAll("tags")).map((t) => t.id));
  const existingTpl = new Set((await idbGetAll("templates")).map((t) => t.id));

  if (data.scope === "all") {
    if (!state.isAdmin) { toast("Gesamt-Backups kann nur der Admin einspielen.", true); return; }
    const existingU = new Set(cacheUsers.map((u) => u.id));
    let addedU = 0, addedT = 0;
    for (const u of data.users || []) {
      if (!existingU.has(u.id)) { await saveUser(u); addedU++; }
    }
    for (const f of data.folders || []) if (!existingF.has(f.id)) await saveFolder(f);
    for (const tg of data.tags || []) if (!existingTag.has(tg.id)) await saveTag(tg);
    for (const tp of data.templates || []) if (!existingTpl.has(tp.id)) await saveTemplate(tp);
    for (const t of data.transcripts) {
      if (!existingT.has(t.id)) { await saveTranscript(t); addedT++; }
    }
    if (data.dictionaries) {
      for (const [uidKey, terms] of Object.entries(data.dictionaries)) {
        let cur = [];
        try { cur = JSON.parse(localStorage.getItem(dictKey(uidKey)) || "[]"); } catch { cur = []; }
        localStorage.setItem(dictKey(uidKey), JSON.stringify(Array.from(new Set([...cur, ...(terms || [])]))));
      }
    }
    await loadUsers();
    toast(addedT + " Diktate und " + addedU + " Profile importiert.");
  } else {
    // Profil-Backup (v2) oder Alt-Backup (v1): landet im aktuellen Profil
    let addedT = 0;
    for (const tg of data.tags || []) {
      if (!existingTag.has(tg.id)) { tg.userId = state.userId; await saveTag(tg); }
    }
    for (const tp of data.templates || []) {
      if (!existingTpl.has(tp.id)) { tp.userId = state.userId; await saveTemplate(tp); }
    }
    for (const f of data.folders || []) {
      if (!existingF.has(f.id)) { f.userId = state.userId; await saveFolder(f); }
    }
    for (const t of data.transcripts) {
      if (!existingT.has(t.id)) {
        t.userId = state.userId;
        if (!Array.isArray(t.tagIds)) t.tagIds = [];
        if (typeof t.notes !== "string") t.notes = "";
        await saveTranscript(t);
        addedT++;
      }
    }
    if (Array.isArray(data.dictionary)) {
      setDictionary(Array.from(new Set([...getDictionary(), ...data.dictionary])));
    }
    toast(addedT + " Diktate in dieses Profil importiert.");
  }

  await reloadCaches();
  refreshSettingsForUser();
  renderDictTags();
  renderFolderRow();
  renderList();
  refreshStats();
}

/* ---------------- Einstellungen ---------------- */

function renderDictionary() {
  const list = $("dict-list");
  list.innerHTML = "";
  const dict = getDictionary();
  if (!dict.length) {
    const s = document.createElement("span");
    s.style.cssText = "color:var(--text-3);font-size:.85rem;";
    s.textContent = "Noch keine Begriffe hinterlegt.";
    list.appendChild(s);
    return;
  }
  dict.forEach((term, i) => {
    const chip = document.createElement("span");
    chip.className = "dict-term";
    const txt = document.createElement("span");
    txt.textContent = term;
    const del = document.createElement("button");
    del.setAttribute("aria-label", "Entfernen");
    del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
    del.onclick = () => {
      const d = getDictionary();
      d.splice(i, 1);
      setDictionary(d);
      renderDictionary();
    };
    chip.appendChild(txt);
    chip.appendChild(del);
    list.appendChild(chip);
  });
}

function addDictTerm() {
  const inp = $("dict-input");
  const term = inp.value.trim();
  if (!term) return;
  const d = getDictionary();
  if (d.some((x) => x.toLowerCase() === term.toLowerCase())) { toast("Begriff ist bereits vorhanden."); return; }
  d.push(term);
  setDictionary(d);
  inp.value = "";
  renderDictionary();
}

/* Zusammenfassungs-Vorlagen */

function renderTemplates() {
  const list = $("tpl-list");
  list.innerHTML = "";
  if (!cacheTemplates.length) {
    const s = document.createElement("span");
    s.style.cssText = "color:var(--text-3);font-size:.85rem;padding-bottom:14px;display:block;";
    s.textContent = "Noch keine Vorlagen angelegt.";
    list.appendChild(s);
    return;
  }
  cacheTemplates.forEach((tpl) => {
    const row = document.createElement("div");
    row.className = "mng-row";
    const nm = document.createElement("div");
    nm.className = "mng-name";
    nm.innerHTML = "<span></span>";
    nm.querySelector("span").textContent = tpl.name;
    const sub = document.createElement("span");
    sub.className = "sub2";
    sub.textContent = tpl.prompt;
    nm.appendChild(sub);
    nm.style.flexDirection = "column";
    nm.style.alignItems = "flex-start";
    row.appendChild(nm);

    const actions = document.createElement("div");
    actions.className = "row-actions";
    const edit = document.createElement("button");
    edit.className = "btn small";
    edit.textContent = "Bearbeiten";
    edit.onclick = () => templateEditor(tpl);
    const del = document.createElement("button");
    del.className = "btn small danger";
    del.textContent = "Loeschen";
    del.onclick = async () => {
      const ok = await modal({ title: "Vorlage loeschen?", text: '"' + tpl.name + '" wird entfernt. Bereits erstellte Zusammenfassungen bleiben erhalten.', confirmLabel: "Loeschen", danger: true });
      if (!ok) return;
      await deleteTemplate(tpl.id);
      await reloadCaches();
      renderTemplates();
      toast("Vorlage geloescht.");
    };
    actions.appendChild(edit);
    actions.appendChild(del);
    row.appendChild(actions);
    list.appendChild(row);
  });
}

async function templateEditor(existing) {
  const out = await modal({
    title: existing ? "Vorlage bearbeiten" : "Neue Zusammenfassungs-Vorlage",
    fields: [
      { key: "name", label: "Name (erscheint im Zusammenfassen-Dialog)", type: "text", value: existing ? existing.name : "", placeholder: "z. B. Aufgabenliste" },
      { key: "prompt", label: "Prompt (Anweisung an die KI)", type: "textarea", value: existing ? existing.prompt : "", placeholder: "z. B. Extrahiere alle Aufgaben und To-dos aus dem Text als Liste mit Verantwortlichen und Fristen, falls genannt." }
    ],
    confirmLabel: existing ? "Speichern" : "Anlegen"
  });
  if (!out || !out.name || !out.prompt) return;
  const tpl = existing
    ? { ...existing, name: out.name, prompt: out.prompt }
    : { id: uid(), userId: state.userId, name: out.name, prompt: out.prompt };
  await saveTemplate(tpl);
  await reloadCaches();
  renderTemplates();
  toast(existing ? "Vorlage gespeichert." : "Vorlage angelegt.");
}

/* Nutzerverwaltung (Admin) */

function renderUsers() {
  const list = $("user-list");
  list.innerHTML = "";
  cacheUsers.forEach((u) => {
    const row = document.createElement("div");
    row.className = "mng-row";
    const nm = document.createElement("div");
    nm.className = "mng-name";
    const span = document.createElement("span");
    span.textContent = u.name;
    nm.appendChild(span);
    if (u.isAdmin) {
      const b = document.createElement("span");
      b.className = "badge-admin";
      b.textContent = "Admin";
      nm.appendChild(b);
    }
    row.appendChild(nm);

    const actions = document.createElement("div");
    actions.className = "row-actions";
    const rn = document.createElement("button");
    rn.className = "btn small";
    rn.textContent = "Umbenennen";
    rn.onclick = async () => {
      const out = await modal({ title: "Profil umbenennen", fields: [{ key: "name", type: "text", value: u.name }], confirmLabel: "Speichern" });
      if (!out || !out.name) return;
      u.name = out.name;
      await saveUser(u);
      await loadUsers();
      renderUsers();
      if (u.id === state.userId) $("current-profile-label").textContent = u.name + (u.isAdmin ? " (Admin)" : "");
      toast("Profil umbenannt.");
    };
    actions.appendChild(rn);

    if (!u.isAdmin) {
      const del = document.createElement("button");
      del.className = "btn small danger";
      del.textContent = "Loeschen";
      del.onclick = async () => {
        const ok = await modal({
          title: 'Profil "' + u.name + '" loeschen?',
          text: "Alle Diktate, Ordner, Tags, Vorlagen und das Woerterbuch dieses Profils werden endgueltig geloescht.",
          confirmLabel: "Endgueltig loeschen", danger: true
        });
        if (!ok) return;
        const [allT, allF, allTags, allTpl] = await Promise.all([
          idbGetAll("transcripts"), idbGetAll("folders"), idbGetAll("tags"), idbGetAll("templates")
        ]);
        for (const t of allT.filter((x) => x.userId === u.id)) {
          await deleteTranscript(t.id);
          await deleteAudio(t.id);
        }
        for (const f of allF.filter((x) => x.userId === u.id)) await deleteFolder(f.id);
        for (const tg of allTags.filter((x) => x.userId === u.id)) await deleteTag(tg.id);
        for (const tp of allTpl.filter((x) => x.userId === u.id)) await deleteTemplate(tp.id);
        localStorage.removeItem(dictKey(u.id));
        await deleteUser(u.id);
        await loadUsers();
        renderUsers();
        toast("Profil geloescht.");
      };
      actions.appendChild(del);
    }
    row.appendChild(actions);
    list.appendChild(row);
  });
}

async function addUserFlow() {
  const out = await modal({ title: "Neues Profil anlegen", fields: [{ key: "name", type: "text", placeholder: "Name des Nutzers" }], confirmLabel: "Anlegen" });
  if (!out || !out.name) return;
  await saveUser({ id: uid(), name: out.name, isAdmin: false, createdAt: Date.now() });
  await loadUsers();
  renderUsers();
  toast('Profil "' + out.name + '" angelegt.');
}

/* Einmalige Verdrahtung + profilabhaengige Aktualisierung */

function bindSettings() {
  $("btn-save-keys").onclick = () => {
    localStorage.setItem(LS_KEYS.openai, $("key-openai").value.trim());
    localStorage.setItem(LS_KEYS.anthropic, $("key-anthropic").value.trim());
    localStorage.setItem(LS_KEYS.gemini, $("key-gemini").value.trim());
    toast("API-Keys gespeichert (nur auf diesem Geraet).");
  };

  document.querySelectorAll("[data-togglekey]").forEach((b) => {
    b.onclick = () => {
      const inp = $(b.dataset.togglekey);
      inp.type = inp.type === "password" ? "text" : "password";
      b.textContent = inp.type === "password" ? "Zeigen" : "Verbergen";
    };
  });

  $("set-lang").onchange  = (e) => localStorage.setItem(LS_KEYS.lang, e.target.value);
  $("set-style").onchange = (e) => {
    localStorage.setItem(LS_KEYS.style, e.target.value);
    state.currentStyle = e.target.value;
    renderStyleChips();
  };
  $("set-stt").onchange = (e) => localStorage.setItem(LS_KEYS.stt, e.target.value);
  $("set-llm").onchange = (e) => localStorage.setItem(LS_KEYS.llm, e.target.value);
  $("set-prov-stt").onchange = (e) => localStorage.setItem(LS_KEYS.provStt, e.target.value);
  $("set-prov-llm").onchange = (e) => localStorage.setItem(LS_KEYS.provLlm, e.target.value);
  $("set-gemini-model").onchange = (e) => localStorage.setItem(LS_KEYS.geminiModel, e.target.value);

  $("dict-add-btn").onclick = addDictTerm;
  $("dict-input").addEventListener("keydown", (e) => { if (e.key === "Enter") addDictTerm(); });

  $("btn-add-tpl").onclick = () => templateEditor(null);
  $("btn-add-user").onclick = addUserFlow;
  $("btn-switch-profile").onclick = async () => { await loadUsers(); showProfileScreen(); };

  $("btn-export-all").onclick = exportUserBackup;
  $("btn-export-full").onclick = exportFullBackup;
  $("btn-import-all").onclick = () => $("import-file").click();
  $("import-file").onchange = (e) => {
    const f = e.target.files[0];
    if (f) importBackup(f);
    e.target.value = "";
  };
}

function refreshSettingsForUser() {
  $("key-openai").value = localStorage.getItem(LS_KEYS.openai) || "";
  $("key-anthropic").value = localStorage.getItem(LS_KEYS.anthropic) || "";
  $("key-gemini").value = localStorage.getItem(LS_KEYS.gemini) || "";
  $("set-lang").value = getSetting(LS_KEYS.lang, "de");
  $("set-style").value = getSetting(LS_KEYS.style, "clean");
  $("set-stt").value = getSetting(LS_KEYS.stt, "gpt-4o-transcribe");
  $("set-llm").value = getSetting(LS_KEYS.llm, "claude-haiku-4-5");
  $("set-prov-stt").value = getSetting(LS_KEYS.provStt, "openai");
  $("set-prov-llm").value = getSetting(LS_KEYS.provLlm, "claude");
  $("set-gemini-model").value = getSetting(LS_KEYS.geminiModel, "gemini-2.5-flash");
  renderDictionary();
  renderTemplates();
  if (state.isAdmin) renderUsers();
}

/* ---------------- Stil-Chips ---------------- */

function renderStyleChips() {
  const wrap = $("style-chips");
  wrap.innerHTML = "";
  STYLES.forEach((s) => {
    const b = document.createElement("button");
    b.className = "chip" + (state.currentStyle === s.id ? " active" : "");
    b.textContent = s.label;
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", state.currentStyle === s.id ? "true" : "false");
    b.onclick = () => { state.currentStyle = s.id; renderStyleChips(); };
    wrap.appendChild(b);
  });
}

/* ---------------- Initialisierung ---------------- */

async function init() {
  await openDB();
  await loadUsers();

  // Navigation
  document.querySelectorAll("nav.tabbar button[data-view]").forEach((b) => {
    b.onclick = () => switchView(b.dataset.view);
  });

  // Profilauswahl
  $("first-run-btn").onclick = firstRunCreateAdmin;
  $("first-run-name").addEventListener("keydown", (e) => { if (e.key === "Enter") firstRunCreateAdmin(); });

  // Diktat
  $("orb").onclick = () => {
    if (!rec.active) { startRecording(); return; }
    if (rec.canPause) { togglePause(); return; }
    stopRecording(false); // Fallback fuer Browser ohne Pause-Unterstuetzung
  };
  $("multi-speaker-toggle").onclick = () => {
    state.multiSpeaker = !state.multiSpeaker;
    updateMultiSpeakerToggle();
    if (state.multiSpeaker) {
      toast("Sprecher-Trennung aktiv. Aufnahmen mit anderen Personen nur mit deren Einwilligung.");
    }
  };
  $("btn-stop-rec").onclick = () => stopRecording(false);
  $("btn-cancel-rec").onclick = () => stopRecording(true);

  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space") return;
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || tag === "button") return;
    if (!$("view-dictate").classList.contains("active")) return;
    if (!$("dictate-result").hidden || !$("dictate-processing").hidden) return;
    if ($("profile-screen").style.display !== "none") return;
    e.preventDefault();
    if (!rec.active) { startRecording(); return; }
    if (rec.canPause) { togglePause(); return; }
    stopRecording(false);
  });

  $("seg-clean").onclick = () => { state.resTab = "clean"; renderResTabs(); };
  $("seg-raw").onclick   = () => { state.resTab = "raw"; renderResTabs(); };
  $("seg-notes").onclick = () => { state.resTab = "notes"; renderResTabs(); };

  $("btn-copy").onclick = () => copyText(resActiveText());
  $("btn-share").onclick = () => shareText(state.current.title, resActiveText());
  $("btn-new-dictate").onclick = resetDictateView;
  $("btn-summarize-new").onclick = () => summarizeFlow(state.current, () => { if (state.current) showNewResult(state.current); });
  $("btn-move-new").onclick = () => moveToFolderFlow(state.current, () => {});
  $("btn-delete-new").onclick = async () => {
    const ok = await modal({ title: "Diktat loeschen?", text: "Dieser Schritt kann nicht rueckgaengig gemacht werden.", confirmLabel: "Loeschen", danger: true });
    if (!ok) return;
    await deleteTranscript(state.current.id);
    await deleteAudio(state.current.id);
    loadAudioInto($("res-audio"), null, "res");
    toast("Diktat geloescht.");
    resetDictateView();
    refreshLibrary();
    refreshStats();
  };

  // Bibliothek
  $("search").addEventListener("input", (e) => { state.search = e.target.value; renderList(); });
  $("btn-back").onclick = closeDetail;
  $("btn-rename").onclick = async () => {
    const t = state.detail;
    const out = await modal({ title: "Titel aendern", fields: [{ key: "name", type: "text", value: t.title || "" }], confirmLabel: "Speichern" });
    if (!out || !out.name) return;
    t.title = out.name;
    await saveTranscript(t);
    renderDetail();
  };
  $("det-seg-clean").onclick = () => { state.detTab = "clean"; renderDetail(); };
  $("det-seg-raw").onclick   = () => { state.detTab = "raw"; renderDetail(); };
  $("det-seg-notes").onclick = () => { state.detTab = "notes"; renderDetail(); };
  $("det-copy").onclick   = () => copyText(detActiveText());
  $("det-share").onclick  = () => shareText(state.detail.title, detActiveText());
  $("det-summarize").onclick = () => summarizeFlow(state.detail, renderDetail);
  $("det-edit-tags").onclick = async () => {
    const t = state.detail;
    const ids = await tagPicker(t.tagIds || []);
    if (ids === null) return;
    t.tagIds = ids;
    await saveTranscript(t);
    await reloadCaches();
    const fresh = cacheTranscripts.find((x) => x.id === t.id);
    if (fresh) state.detail = fresh;
    renderDetail();
    toast("Tags aktualisiert.");
  };
  $("det-edit-notes").onclick = async () => {
    const t = state.detail;
    const out = await modal({
      title: "Notizen bearbeiten",
      fields: [{ key: "notes", type: "textarea", value: t.notes || "", placeholder: "Notizen zum Diktat …" }],
      confirmLabel: "Speichern"
    });
    if (out === null) return;
    t.notes = out.notes;
    await saveTranscript(t);
    renderDetail();
    renderList();
    toast("Notizen gespeichert.");
  };
  $("det-move").onclick   = () => moveToFolderFlow(state.detail, renderDetail);
  $("det-export").onclick = () => exportSingle(state.detail);
  $("det-delete").onclick = async () => {
    const ok = await modal({ title: "Diktat loeschen?", text: "Dieser Schritt kann nicht rueckgaengig gemacht werden.", confirmLabel: "Loeschen", danger: true });
    if (!ok) return;
    await deleteTranscript(state.detail.id);
    await deleteAudio(state.detail.id);
    toast("Diktat geloescht.");
    closeDetail();
    refreshStats();
  };

  // Einstellungen (einmalige Verdrahtung)
  bindSettings();

  // Service Worker (PWA)
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  // Dauerhafte Speicherung anfragen (schuetzt IndexedDB auf iOS vor Aufraeumaktionen)
  if (navigator.storage?.persist) {
    navigator.storage.persist().catch(() => {});
  }

  // Immer mit der Profilauswahl starten
  showProfileScreen();
}

document.addEventListener("DOMContentLoaded", init);
