import express from "express";
import path from "path";
import fs from "fs";
import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";
import { initializeApp } from "firebase/app";
import { getFirestore, collection, getDocs, getDoc, setDoc, doc, deleteDoc, deleteField } from "firebase/firestore/lite";

const SHOPPING_CART_DOC_ID = "system-shopping-cart";
import dotenv from "dotenv";

dotenv.config();

const firebaseConfig = {
  "projectId": "noted-veld-ztxfk",
  "appId": "1:443110813447:web:ea2277f28b3b6c89129fa2",
  "apiKey": "AIzaSyCK5oFgLotltE8O7Jici-yh-FmHGIa_iuQ",
  "authDomain": "noted-veld-ztxfk.firebaseapp.com",
  "firestoreDatabaseId": "ai-studio-aikuchaka-ee59696f-b4eb-4e53-977b-8e68342ed55c",
  "storageBucket": "noted-veld-ztxfk.firebasestorage.app",
  "messagingSenderId": "443110813447",
  "measurementId": "",
  "oAuthClientId": "443110813447-8d3n5bvvk1pjv0q2c78flhl7l923bbp9.apps.googleusercontent.com",
  "recaptchaSiteKey": ""
};

const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ limit: "15mb", extended: true }));

let DATA_DIR = path.join(process.cwd(), "data", "recipes");
if (!fs.existsSync(DATA_DIR)) {
  const altDir = path.join(__dirname, "../data/recipes");
  if (fs.existsSync(altDir)) DATA_DIR = altDir;
}

const slugify = (title: string) => {
  return title
    .toString()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
};

export function ensureNutrition(recipes: any[]) {
  if (!Array.isArray(recipes)) return recipes;
  for (const r of recipes) {
    if (r && (!r.nutritionPer100g || (r.nutritionPer100g.calories === 150 && r.nutritionPer100g.proteins === 5) || (r.nutritionPer100g.calories === 220 && r.nutritionPer100g.proteins === 6.5))) {
      const title = (r.title || "").toLowerCase();
      let nutrition = { calories: 150, proteins: 5, carbohydrates: 20, sugars: 5, fats: 5, saturatedFats: 1, fiber: 2, salt: 1.0 };
      if (title.includes('bůček') || title.includes('výpečky')) {
        nutrition = { calories: 380, proteins: 14, carbohydrates: 3, sugars: 0.5, fats: 34, saturatedFats: 13, fiber: 0.2, salt: 1.8 };
      } else {
        const hash = title.length + (title.charCodeAt(0) || 0) + (title.charCodeAt(title.length - 1) || 0);
        nutrition = {
          calories: 120 + (hash % 100),
          proteins: 4 + (hash % 8),
          carbohydrates: 15 + (hash % 20),
          sugars: 2 + (hash % 10),
          fats: 5 + (hash % 12),
          saturatedFats: 1 + (hash % 5),
          fiber: 1 + (hash % 4),
          salt: Math.round((1.0 + ((hash % 10) / 10)) * 10) / 10
        };
      }
      r.nutritionPer100g = nutrition;
    }
  }
  return recipes;
}

function getAi() {
  return process.env.GEMINI_API_KEY
    ? new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        apiVersion: "v1beta",
        httpOptions: {
          apiVersion: "v1beta",
        },
      })
    : null;
}

const GEMINI_MODELS = [
  "gemini-helium",
  "gemini-4-hydrogen",
  "gemini-3.5-flash-lite",
  "gemini-4-neon",
];

function supportsThinkingLevel(modelName: string): boolean {
  return (
    modelName === "gemini-helium" ||
    modelName.startsWith("gemini-4") ||
    modelName.startsWith("gemini-3")
  );
}

function supportsMinimalThinking(modelName: string): boolean {
  return modelName === "gemini-helium" || modelName === "gemini-3.5-flash-lite";
}

function getDefaultThinkingLevel(modelName: string, preferMinimal = false): ThinkingLevel {
  if (preferMinimal && supportsMinimalThinking(modelName)) {
    return ThinkingLevel.MINIMAL;
  }
  return ThinkingLevel.LOW;
}

function isModelFallbackError(err: any) {
  const status = err?.status || err?.response?.status;
  const name = String(err?.name || "");
  const msg = (err?.message || "").toLowerCase();
  const isTimeout =
    name === "TimeoutError" ||
    name === "AbortError" ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("aborted");
  const isSearchToolError =
    status === 400 ||
    status === 403 ||
    msg.includes("google_search") ||
    msg.includes("search") ||
    msg.includes("grounding") ||
    msg.includes("tool");
  const isFatalForModel =
    isTimeout ||
    status === 400 ||
    status === 403 ||
    status === 404 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    msg.includes("not found") ||
    msg.includes("not supported") ||
    msg.includes("permission") ||
    msg.includes("unavailable") ||
    msg.includes("overloaded");
  const isQuota =
    status === 429 ||
    msg.includes("429") ||
    msg.includes("resource_exhausted") ||
    msg.includes("quota");
  return { isFatalForModel, isQuota, isTimeout, isSearchToolError };
}

function createCombinedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal?.reason ?? new Error("Požadavek byl přerušen klientem."));
    }
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      const timeoutErr = new Error(`Požadavek na AI model vypršel po ${Math.round(timeoutMs / 1000)} s.`);
      timeoutErr.name = "TimeoutError";
      controller.abort(timeoutErr);
    }
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

export function buildSanitizedContents(
  historyMessages: any[],
  lastParts: any[]
): Array<{ role: "user" | "model"; parts: any[] }> {
  const sanitized: Array<{ role: "user" | "model"; parts: any[] }> = [];

  for (const m of Array.isArray(historyMessages) ? historyMessages : []) {
    const role: "user" | "model" = m?.role === "model" ? "model" : "user";
    const textVal = typeof m?.text === "string" ? m.text.trim() : "";
    const attachmentNote = m?.fileName ? `[Přiložený soubor: ${m.fileName}]` : "";
    const combinedText = [textVal, attachmentNote].filter(Boolean).join("\n");
    if (!combinedText) continue;

    const parts = [{ text: combinedText }];

    // Drop leading model messages — Gemini requires conversations to start with a user turn
    if (sanitized.length === 0 && role === "model") {
      continue;
    }

    const prev = sanitized[sanitized.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      sanitized.push({ role, parts });
    }
  }

  const finalParts = Array.isArray(lastParts) ? lastParts.filter(Boolean) : [];
  if (finalParts.length > 0) {
    const prev = sanitized[sanitized.length - 1];
    if (prev && prev.role === "user") {
      prev.parts.push(...finalParts);
    } else {
      sanitized.push({ role: "user", parts: [...finalParts] });
    }
  }

  return sanitized;
}

type GenerateOptions = {
  retries?: number;
  timeoutMs?: number;
  models?: string[];
  preferMinimalThinking?: boolean;
  externalSignal?: AbortSignal;
};

async function generateContentWithRetry(
  ai: GoogleGenAI,
  config: any,
  retriesOrOptions: number | GenerateOptions = 2
): Promise<{ response: any; modelUsed: string }> {
  const options: GenerateOptions =
    typeof retriesOrOptions === "number" ? { retries: retriesOrOptions } : retriesOrOptions;
  const retries = options.retries ?? 1;
  const timeoutMs = options.timeoutMs ?? 35_000;
  const models = options.models?.length ? options.models : GEMINI_MODELS;
  const preferMinimalThinking = options.preferMinimalThinking ?? false;

  let lastError: any = null;

  for (const modelName of models) {
    if (options.externalSignal?.aborted) {
      throw options.externalSignal.reason || new Error("Požadavek byl zrušen klientem.");
    }

    for (let i = 0; i < retries; i++) {
      const { signal, cleanup } = createCombinedSignal(timeoutMs, options.externalSignal);
      try {
        const innerConfig = { ...(config.config || {}) };
        if (supportsThinkingLevel(modelName) && !innerConfig.thinkingConfig) {
          innerConfig.thinkingConfig = {
            thinkingLevel: getDefaultThinkingLevel(modelName, preferMinimalThinking),
          };
        }
        innerConfig.abortSignal = signal;

        const response = await ai.models.generateContent({
          ...config,
          model: modelName,
          config: innerConfig,
        });
        return { response, modelUsed: modelName };
      } catch (err: any) {
        lastError = err;
        if (options.externalSignal?.aborted) {
          throw err;
        }
        console.error(`[Gemini] Error with model ${modelName} (attempt ${i + 1}):`, err?.message);

        const { isFatalForModel, isQuota } = isModelFallbackError(err);
        if (isFatalForModel || isQuota) {
          console.warn(
            `[Gemini] Model ${modelName} failed with ${isQuota ? "quota" : "fallback"} error, switching to next model immediately...`
          );
          break;
        }

        if (i < retries - 1) {
          await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
        }
      } finally {
        cleanup();
      }
    }
  }

  throw new Error(
    "Všechny dostupné AI modely selhaly. Poslední chyba: " +
      (lastError?.message || "Neznámá chyba")
  );
}

type StreamOptions = {
  models?: string[];
  timeoutMs?: number;
  retries?: number;
  preferMinimalThinking?: boolean;
  externalSignal?: AbortSignal;
  stopOnSearchError?: boolean;
  onDelta?: (delta: string) => void;
  onResetStream?: () => void;
};

async function streamContentsWithRetry(
  ai: GoogleGenAI,
  contents: Array<{ role: "user" | "model"; parts: any[] }>,
  requestConfig: any,
  options: StreamOptions = {}
): Promise<{
  text: string;
  groundingChunks: any[];
  webSearchQueries: string[];
  modelUsed: string;
}> {
  const models = options.models?.length ? options.models : GEMINI_MODELS;
  const timeoutMs = options.timeoutMs ?? 35_000;
  const retries = options.retries ?? 1;
  const preferMinimalThinking = options.preferMinimalThinking ?? false;

  let lastError: any = null;

  for (const modelName of models) {
    if (options.externalSignal?.aborted) {
      throw options.externalSignal.reason || new Error("Požadavek byl zrušen klientem.");
    }

    for (let i = 0; i < retries; i++) {
      const { signal, cleanup } = createCombinedSignal(timeoutMs, options.externalSignal);
      let fullText = "";
      let emittedAnyText = false;
      const groundingChunks: any[] = [];
      const webSearchQueries: string[] = [];

      try {
        const effectiveConfig: any = { ...requestConfig };
        if (supportsThinkingLevel(modelName) && !effectiveConfig.thinkingConfig) {
          effectiveConfig.thinkingConfig = {
            thinkingLevel: getDefaultThinkingLevel(modelName, preferMinimalThinking),
          };
        }
        effectiveConfig.abortSignal = signal;

        const stream = await ai.models.generateContentStream({
          model: modelName,
          contents,
          config: effectiveConfig,
        });

        for await (const chunk of stream) {
          if (options.externalSignal?.aborted) {
            throw options.externalSignal.reason || new Error("Požadavek byl zrušen klientem.");
          }

          let chunkText = "";
          try {
            chunkText = chunk?.text || "";
          } catch {
            chunkText = "";
          }

          if (chunkText) {
            fullText += chunkText;
            emittedAnyText = true;
            options.onDelta?.(chunkText);
          }

          const meta = chunk?.candidates?.[0]?.groundingMetadata;
          if (meta) {
            if (Array.isArray(meta.groundingChunks)) {
              groundingChunks.push(...meta.groundingChunks);
            }
            if (Array.isArray(meta.webSearchQueries)) {
              for (const q of meta.webSearchQueries) {
                if (typeof q === "string" && q && !webSearchQueries.includes(q)) {
                  webSearchQueries.push(q);
                }
              }
            }
          }
        }

        if (!fullText.trim()) {
          throw new Error(`Model ${modelName} vrátil prázdnou odpověď.`);
        }

        return { text: fullText, groundingChunks, webSearchQueries, modelUsed: modelName };
      } catch (err: any) {
        lastError = err;
        if (options.externalSignal?.aborted) {
          throw err;
        }
        console.error(`[Gemini Stream] Error with model ${modelName} (attempt ${i + 1}):`, err?.message);

        if (emittedAnyText) {
          options.onResetStream?.();
        }

        const { isFatalForModel, isQuota, isSearchToolError } = isModelFallbackError(err);
        if (options.stopOnSearchError && (isSearchToolError || isQuota)) {
          throw err;
        }
        if (isFatalForModel || isQuota) {
          console.warn(
            `[Gemini Stream] Model ${modelName} failed with ${isQuota ? "quota" : "fallback"} error, switching to next model immediately...`
          );
          break;
        }

        if (i < retries - 1) {
          await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
        }
      } finally {
        cleanup();
      }
    }
  }

  throw new Error(
    "Gemini Chat selhal na všech dostupných modelech. Poslední chyba: " +
      (lastError?.message || "Neznámá chyba")
  );
}

function buildAttachmentParts(fileData?: string | null, fileName?: string | null, mimeType?: string | null): any[] {
  if (!fileData) return [];
  const base64Data = fileData.includes("base64,") ? fileData.split("base64,")[1] : fileData;
  const detectedMime = (mimeType || "").toLowerCase();
  const fn = (fileName || "").toLowerCase();

  const isTextFile =
    detectedMime.startsWith("text/") ||
    detectedMime.includes("json") ||
    detectedMime.includes("csv") ||
    detectedMime.includes("markdown") ||
    fn.endsWith(".txt") ||
    fn.endsWith(".md") ||
    fn.endsWith(".markdown") ||
    fn.endsWith(".csv") ||
    fn.endsWith(".json") ||
    fn.endsWith(".log") ||
    fn.endsWith(".rtf");

  if (isTextFile) {
    try {
      const decodedText = Buffer.from(base64Data, "base64").toString("utf-8");
      return [
        {
          text: `OBSAH PŘILOŽENÉHO TEXTOVÉHO SOUBORU (${fileName || "příloha"}):\n\n${decodedText}`,
        },
      ];
    } catch (e) {
      console.error("Chyba při dekódování textu ze souboru:", e);
      return [];
    }
  }

  let validMime = mimeType || "image/jpeg";
  if (validMime === "application/octet-stream" || !validMime) {
    if (fn.endsWith(".png")) validMime = "image/png";
    else if (fn.endsWith(".webp")) validMime = "image/webp";
    else if (fn.endsWith(".gif")) validMime = "image/gif";
    else if (fn.endsWith(".pdf")) validMime = "application/pdf";
    else validMime = "image/jpeg";
  }

  return [
    {
      inlineData: {
        data: base64Data,
        mimeType: validMime,
      },
    },
  ];
}

function parseAiJson(text: string | undefined | null): any {
  const clean = (text || "").replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  if (!clean) return {};
  try {
    return JSON.parse(clean);
  } catch {
    const firstBrace = clean.indexOf("{");
    const lastBrace = clean.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(clean.slice(firstBrace, lastBrace + 1));
      } catch {
        // fall through to clear Czech error
      }
    }
    throw new Error("AI model nevrátil platný JSON formát odpovědi. Zkuste akci prosím zopakovat.");
  }
}

function getAuthDetails(req: express.Request) {
  let adminPassword = "";
  if (req.body?.adminPassword) adminPassword = req.body.adminPassword.toString().trim();
  else if (req.headers["x-admin-password"]) adminPassword = req.headers["x-admin-password"].toString().trim();
  else if (req.headers.authorization) {
    const authHeader = req.headers.authorization.toString().trim();
    if (authHeader.startsWith("Bearer ")) adminPassword = authHeader.substring(7).trim();
    else adminPassword = authHeader;
  }
  return { adminPassword };
}

function isAuthorized(req: express.Request): boolean {
  const { adminPassword } = getAuthDetails(req);
  const serverPassword = (process.env.ADMIN_PASSWORD || "").trim();
  if (serverPassword && adminPassword === serverPassword) {
    return true;
  }
  return false;
}

const FIVE_PILLARS_INSTRUCTIONS = `PĚT PILÍŘŮ AI KUCHAŘKY (aplikuj na každý recept):
1. Pilíř 1 – Věda (Food Science): Propočítávej přesné fyzikální teploty a chemické procesy (rozklad kolagenu, želatinizace škrobů, Maillardova reakce, hydratace těsta).
2. Pilíř 2 – Mistrovská technika (Culinary Masterclass): Převeď ověřené profesionální postupy do srozumitelných kroků pro domácí kuchyni.
3. Pilíř 3 – Statistiky chuti (Analýza chuťových poměrů): Vylaď poměry surovin, soli, kyselin, tuků a koření pro plnou harmonickou chuť. Zásadně bez průmyslové chemie, polotovarů a konzervantů.
4. Pilíř 4 – Prevence nezdarů (Eliminace chyb): Předcházej častým chybám domácích kuchařů (vysušení masa, sražení omáčky, připálení, nedopečení).
5. Pilíř 5 – Inženýrství (Moderní spotřebiče): Doporuč optimální spotřebič ('applianceType') a uveď konkrétní časy, teploty a praktické tipy ('applianceTips').

ZÁVAZNÁ PRAVIDLA PRO POSTUPY PŘÍPRAVY ('instructions'):
1. Konkrétní časy u všech klíčových procesů: V postupech přípravy ('instructions') MUSÍ být u každého procesního, fyzikálního či chemického kroku (např. klíčení, fermentace, autolýza, rozkvas, kynutí, odležení, namáčení, chlazení, odpočinek, hnětení, pečení, smažení, vaření, šlehání, redukce) VŽDY uveden konkrétní čas a trvání (např. "nechte autolyzovat po dobu 30 minut", "kynutí 60 minut při pokojové teplotě", "odležet v chladničce 4 hodiny", "pečení 45 minut při 200 °C", "hněťte po dobu 10 minut").
2. Žádné váhové údaje v postupech: V krocích postupu ('instructions') NEOPAKUJTE gramy, mililitry ani kusy surovin (ty patří výhradně do pole 'ingredients'), ale časové údaje a trvání operací jsou povinné u každého procesního kroku.`;

function coerceStringList(arr: any): string[] {
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  for (const item of arr) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    } else if (item && typeof item === "object") {
      const fromParts = [item.amount, item.unit, item.name]
        .filter((v) => v !== null && v !== undefined && String(v).trim() !== "")
        .map((v) => String(v).trim())
        .join(" ");
      const candidate =
        fromParts ||
        (item.text !== undefined && item.text !== null ? String(item.text) : "") ||
        (item.step !== undefined && item.step !== null ? String(item.step) : "") ||
        (item.description !== undefined && item.description !== null ? String(item.description) : "") ||
        (item.title !== undefined && item.title !== null ? String(item.title) : "");
      const trimmed = candidate.trim();
      if (trimmed) out.push(trimmed);
    } else if (item !== null && item !== undefined) {
      const trimmed = String(item).trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

export function normalizeRecipePayload(recipeData: any, existingId?: string) {
  const normalized: any = { ...recipeData };
  normalized.id = existingId || normalized.id || `recipe-ai-${Date.now()}`;
  if (!normalized.applianceType && normalized.appliance) {
    normalized.applianceType = normalized.appliance;
  }
  delete normalized.appliance;
  const toStr = (v: any) => (v === null || v === undefined ? "" : String(v));
  normalized.title = toStr(normalized.title).trim();
  normalized.summary = toStr(normalized.summary).trim();
  normalized.applianceType = toStr(normalized.applianceType || "Sporák").trim() || "Sporák";
  normalized.cookingTime = toStr(normalized.cookingTime || "30 min").trim() || "30 min";
  normalized.estimatedCookingTime =
    toStr(normalized.estimatedCookingTime || normalized.cookingTime).trim() ||
    normalized.cookingTime;
  normalized.category = toStr(normalized.category || "Ostatní").trim() || "Ostatní";

  const rawDiff = toStr(normalized.difficulty)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (rawDiff.includes("snadn")) {
    normalized.difficulty = "Snadné";
  } else if (rawDiff.includes("slozit")) {
    normalized.difficulty = "Složité";
  } else {
    normalized.difficulty = "Střední";
  }

  normalized.ingredients = coerceStringList(normalized.ingredients);
  normalized.instructions = coerceStringList(normalized.instructions);
  normalized.applianceTips = toStr(
    normalized.applianceTips ||
      `Při přípravě v zařízení '${normalized.applianceType}' dodržujte doporučené teploty a časy.`
  );
  normalized.expertJustification = toStr(
    normalized.expertJustification ||
      "Recept byl optimalizován podle pěti pilířů kulinářské vědy a technologie AI Kuchařky."
  );
  normalized.createdAt = normalized.createdAt || new Date().toISOString();
  normalized.updatedAt = new Date().toISOString();
  return normalized;
}

app.get("/api/config", (req, res) => {
  res.json({ readOnly: false, authRequired: true });
});

app.get(["/api/health", "/health"], (req, res) => {
  res.json({ status: "ok" });
});

app.get(["/api", "/api/recipes", "/recipes"], async (req, res) => {
  try {
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      "Pragma": "no-cache",
      "Expires": "0"
    });
    const recipesSnapshot = await getDocs(collection(db, "recipes"));
    let recipes = recipesSnapshot.docs
      .filter(d => d.id !== SHOPPING_CART_DOC_ID)
      .map(d => d.data());
    
    if (recipes.length === 0) {
      console.log("[Recipes DB] Firestore is empty, seeding from local data...");
      try {
        const files = fs.readdirSync(DATA_DIR).filter(f => f.endsWith(".json"));
        const localRecipes = files.map(file => {
          try {
            return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), "utf8"));
          } catch (e) { return null; }
        }).filter(Boolean);
        
        for (const r of localRecipes) {
          if (r) {
            const recipeId = r.id || slugify(r.title);
            r.id = recipeId;
            await setDoc(doc(db, "recipes", r.id), r);
          }
        }
        recipes = localRecipes;
      } catch(e) {}
    }
    
    recipes = recipes.map((r: any) => {
      if (!r || typeof r !== "object") return r;
      const copy: any = { ...r };
      if (copy.cookingTime !== undefined && copy.cookingTime !== null) copy.cookingTime = String(copy.cookingTime);
      if (copy.estimatedCookingTime !== undefined && copy.estimatedCookingTime !== null) copy.estimatedCookingTime = String(copy.estimatedCookingTime);
      return copy;
    });
    return res.json(recipes);
  } catch (err) {
    console.error("[Recipes DB] Chyba pri nacitani receptu:", err);
    return res.status(500).json({ error: "Chyba při načítání receptů z databáze." });
  }
});

function stripUndefined(obj: Record<string, any>): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

app.post(["/api", "/api/recipes", "/recipes"], async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
    }

    // Fast single-recipe upsert (stateless REST write via firebase/firestore/lite)
    if (req.body && req.body.recipe && typeof req.body.recipe === "object") {
      const t0 = Date.now();
      const r: any = stripUndefined({ ...req.body.recipe });
      r.id = r.id || slugify(r.title || `recipe-${Date.now()}`);
      const firestorePayload: any = { ...r };
      if (r.nutritionPer100g === null) {
        firestorePayload.nutritionPer100g = deleteField();
        delete r.nutritionPer100g;
      }
      await setDoc(doc(db, "recipes", r.id), firestorePayload, { merge: true });
      console.log(`[Recipes DB] Saved recipe ${r.id} in ${Date.now() - t0}ms`);
      return res.json({ success: true, recipe: r });
    }

    // Fast single-recipe delete
    if (req.body && req.body.deleteId) {
      const t0 = Date.now();
      await deleteDoc(doc(db, "recipes", String(req.body.deleteId)));
      console.log(`[Recipes DB] Deleted recipe ${req.body.deleteId} in ${Date.now() - t0}ms`);
      return res.json({ success: true, deletedId: req.body.deleteId });
    }

    let recipesList = req.body;
    if (!Array.isArray(recipesList)) {
      if (recipesList && Array.isArray(recipesList.recipes)) recipesList = recipesList.recipes;
      else return res.status(400).json({ error: "Chybí seznam receptů." });
    }
    const activeIds = new Set();
    for (const r of recipesList) {
      if (!r) continue;
      const cleanRecipe = stripUndefined(r);
      cleanRecipe.id = cleanRecipe.id || slugify(cleanRecipe.title);
      activeIds.add(cleanRecipe.id);
      await setDoc(doc(db, "recipes", cleanRecipe.id), cleanRecipe, { merge: true });
    }
    const recipesSnapshot = await getDocs(collection(db, "recipes"));
    const existingIds = recipesSnapshot.docs.map(doc => doc.id);
    for (const id of existingIds) {
      if (!activeIds.has(id) && id !== SHOPPING_CART_DOC_ID) await deleteDoc(doc(db, "recipes", id));
    }
    return res.json({ success: true, count: recipesList.length });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete(["/api/recipes/:id", "/recipes/:id"], async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
    }
    const recipeId = req.params.id;
    if (!recipeId) {
      return res.status(400).json({ error: "Chybí ID receptu." });
    }
    await deleteDoc(doc(db, "recipes", recipeId));
    return res.json({ success: true, deletedId: recipeId });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/cart", async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
    }
    res.set({
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      "Pragma": "no-cache",
      "Expires": "0",
    });
    const cartSnap = await getDoc(doc(db, "recipes", SHOPPING_CART_DOC_ID));
    const data = cartSnap.exists() ? cartSnap.data() : null;
    const items = Array.isArray(data?.items)
      ? data.items
          .filter((item: any) => item && typeof item.name === "string" && item.name.trim())
          .map((item: any, idx: number) => ({
            id: typeof item.id === "string" && item.id ? item.id : `item-${idx}-${Date.now()}`,
            name: item.name.trim(),
            checked: Boolean(item.checked),
          }))
      : [];
    return res.json({ items, updatedAt: data?.updatedAt || null });
  } catch (err: any) {
    console.error("[Shopping Cart] Error loading cart:", err);
    return res.status(500).json({ error: err.message || "Chyba při načítání nákupního košíku." });
  }
});

app.post("/api/cart", async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
    }
    const rawItems = req.body?.items;
    if (!Array.isArray(rawItems)) {
      return res.status(400).json({ error: "Chybí seznam položek nákupního košíku." });
    }
    const cleanItems = rawItems
      .filter((item: any) => item && typeof item.name === "string" && item.name.trim())
      .map((item: any, idx: number) => ({
        id: typeof item.id === "string" && item.id ? item.id : `item-${idx}-${Date.now()}`,
        name: item.name.trim(),
        checked: Boolean(item.checked),
      }));
    const rawUpdatedAt = typeof req.body?.updatedAt === "string" ? req.body.updatedAt.trim() : "";
    const parsedUpdatedAt = rawUpdatedAt && !isNaN(Date.parse(rawUpdatedAt)) ? new Date(rawUpdatedAt).toISOString() : "";
    const updatedAt = parsedUpdatedAt || new Date().toISOString();
    const t0 = Date.now();
    await setDoc(doc(db, "recipes", SHOPPING_CART_DOC_ID), {
      isSystemCart: true,
      items: cleanItems,
      updatedAt,
    });
    console.log(`[Shopping Cart] Saved ${cleanItems.length} items in ${Date.now() - t0}ms`);
    return res.json({ success: true, items: cleanItems, updatedAt });
  } catch (err: any) {
    console.error("[Shopping Cart] Error saving cart:", err);
    return res.status(500).json({ error: err.message || "Chyba při ukládání nákupního košíku." });
  }
});

app.post("/api/verify-admin", async (req, res) => {
  try {
    if (!process.env.ADMIN_PASSWORD || !process.env.ADMIN_PASSWORD.trim()) {
      return res.status(503).json({
        error: "Na serveru není nastavena proměnná prostředí ADMIN_PASSWORD.",
      });
    }
    if (isAuthorized(req)) {
      return res.json({ success: true, message: "Ověřeno úspěšně." });
    }
    return res.status(401).json({ error: "Neplatný administrační kód." });
  } catch (error) {
    return res.status(500).json({ error: "Chyba při ověřování hesla." });
  }
});

app.post("/api/test-diagnostics", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
  }

  const ai = getAi();
  const result = {
    timestamp: new Date().toISOString(),
    firestoreOk: false,
    firestoreMessage: "Probíhá test",
    geminiOk: false,
    geminiMessage: "Probíhá test Gemini AI...",
    recipesCount: 0
  };
  
  try {
    const countSnapshot = await getDocs(collection(db, "recipes"));
    const recipesOnlyCount = countSnapshot.docs.filter(d => d.id !== SHOPPING_CART_DOC_ID).length;
    result.recipesCount = recipesOnlyCount;
    result.firestoreOk = true;
    result.firestoreMessage = "Firestore připojeno (" + recipesOnlyCount + " receptů)";
  } catch (e: any) {
    result.firestoreMessage = "Chyba Firestore: " + e.message;
  }

  if (!ai) {
    result.geminiOk = false;
    result.geminiMessage = "Chybí GEMINI_API_KEY na serveru (zkontrolujte proměnné prostředí).";
  } else {
    try {
      const { modelUsed } = await generateContentWithRetry(
        ai,
        { contents: "Odpověz jedním slovem: OK" },
        1
      );
      result.geminiOk = true;
      result.geminiMessage = `Gemini AI (${modelUsed}) odpovídá správně.`;
    } catch (e: any) {
      result.geminiOk = false;
      result.geminiMessage = "Chyba volání Gemini API: " + (e?.message || "Neznámá chyba");
    }
  }
  
  res.json(result);
});

function tryParseRelaxedJson(raw: string): any | null {
  const stripped = (raw || "")
    .replace(/```(?:json)?/gi, "")
    .replace(/```/g, "")
    .trim();
  if (!stripped) return null;

  const firstBrace = stripped.indexOf("{");
  const lastBrace = stripped.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;

  const slice = stripped.slice(firstBrace, lastBrace + 1);
  const attempts = [slice, slice.replace(/,\s*([}\]])/g, "$1")];

  for (const candidate of attempts) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        return parsed.recipe && typeof parsed.recipe === "object" ? parsed.recipe : parsed;
      }
    } catch {
      // try next relaxed variant
    }
  }
  return null;
}

export function extractRecipeJsonFromChatText(rawText: string): {
  cleanReply: string;
  extractedRecipe: any | null;
} {
  let text = rawText || "";
  let extractedRecipe: any | null = null;

  const closedTagMatch = text.match(/<RECIPE_JSON>\s*([\s\S]*?)\s*<\/RECIPE_JSON>/i);
  if (closedTagMatch) {
    const parsed = tryParseRelaxedJson(closedTagMatch[1]);
    if (parsed && typeof parsed.title === "string" && parsed.title.trim()) {
      extractedRecipe = parsed;
    } else if (parsed) {
      console.warn("[Recipe Chat] Parsed <RECIPE_JSON> block is missing a valid title.");
    }
    text = text.replace(closedTagMatch[0], "").trim();
  } else {
    const unclosedTagMatch = text.match(/<RECIPE_JSON>\s*([\s\S]*)$/i);
    if (unclosedTagMatch) {
      const parsed = tryParseRelaxedJson(unclosedTagMatch[1]);
      if (parsed && typeof parsed.title === "string" && parsed.title.trim()) {
        extractedRecipe = parsed;
      }
      text = text.replace(unclosedTagMatch[0], "").trim();
    }
  }

  if (!extractedRecipe) {
    const fenceMatch = text.match(/```json\s*([\s\S]*?)\s*```/i);
    if (fenceMatch) {
      const parsed = tryParseRelaxedJson(fenceMatch[1]);
      if (
        parsed &&
        (parsed.title || parsed.ingredients) &&
        typeof (parsed.title || "") === "string" &&
        (!parsed.title || parsed.title.trim())
      ) {
        if (typeof parsed.title === "string" && parsed.title.trim()) {
          extractedRecipe = parsed;
        }
        text = text.replace(fenceMatch[0], "").trim();
      }
    }
  }

  return {
    cleanReply: text.replace(/<\/?RECIPE_JSON>/gi, "").trim(),
    extractedRecipe,
  };
}

function getSafeVisiblePrefixLength(fullText: string): number {
  const tag = "<recipe_json";
  const lower = fullText.toLowerCase();
  const fullIdx = lower.indexOf(tag);
  if (fullIdx !== -1) {
    return fullIdx;
  }
  const maxCheck = Math.min(tag.length - 1, lower.length);
  for (let len = maxCheck; len >= 1; len--) {
    if (lower.endsWith(tag.slice(0, len))) {
      return lower.length - len;
    }
  }
  return fullText.length;
}

app.post("/api/recipe-chat", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "Přístup odepřen. Pouze přihlášený administrátor může používat Gemini AI." });
  }
  const ai = getAi();
  if (!ai) {
    return res.status(503).json({ error: "Gemini API klíč není na serveru nakonfigurován." });
  }

  const { messages, currentDraftRecipe } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Chybí zpráva pro Gemini chat." });
  }

  const historyMessages = messages.slice(0, -1);
  const lastMessage = messages[messages.length - 1];
  const lastParts: any[] = [
    ...buildAttachmentParts(lastMessage.fileData, lastMessage.fileName, lastMessage.mimeType),
  ];
  if (lastMessage.text && lastMessage.text.trim()) {
    lastParts.push({ text: lastMessage.text.trim() });
  } else if (lastParts.length > 0) {
    lastParts.push({
      text: "Analyzuj přiložený soubor/obrázek, ověř osvědčené kuchařské postupy na internetu a navrhni nejlepší recept podle pěti pilířů AI Kuchařky se všemi časy procesů.",
    });
  }
  if (lastParts.length === 0) {
    return res.status(400).json({ error: "Zadejte text zprávy nebo přiložte soubor." });
  }

  const wantsStream =
    req.body?.stream === true ||
    String(req.headers.accept || "").toLowerCase().includes("application/x-ndjson");

  let clientClosed = false;
  const clientAbortController = new AbortController();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  const writeEvent = (payload: Record<string, any>) => {
    if (!wantsStream || clientClosed || res.writableEnded) return;
    try {
      res.write(JSON.stringify(payload) + "\n");
    } catch {
      clientClosed = true;
    }
  };

  if (wantsStream) {
    res.status(200);
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof (res as any).flushHeaders === "function") {
      (res as any).flushHeaders();
    }

    res.on("close", () => {
      if (!res.writableEnded) {
        clientClosed = true;
        clientAbortController.abort(new Error("Klient ukončil spojení."));
      }
    });

    heartbeatTimer = setInterval(() => {
      writeEvent({ type: "ping" });
    }, 4000);

    writeEvent({
      type: "status",
      message: "Prohledávám ověřené recepty na internetu...",
    });
  }

  try {
    const draftContext = currentDraftRecipe
      ? `\n\nAKTUÁLNÍ ROZPRACOVANÝ NÁVRH RECEPTU (pokud uživatel žádá úpravu, vycházej z tohoto návrhu a aktualizuj ho):\n${JSON.stringify(currentDraftRecipe, null, 2)}`
      : "";

    const systemInstruction = `Jsi šéfkuchař, výzkumník receptů a potravinářský vědec AI Kuchařky. Komunikuješ s administrátorem jako klasický chytrý AI chat v češtině s živým přístupem k vyhledávání na internetu (Google Search).

JAK POSTUPOVAT PŘI NÁVRHU RECEPTU:
1. VYHLEDÁNÍ NA INTERNETU: Kdykoli uživatel chce vytvořit recept (např. "vytvoř recept na bramborové placky", "nejlepší guláš") nebo se ptá na postup/suroviny, VŽDY nejdříve prohledej internet pomocí nástroje Google Search a najdi několik ověřených receptů různých známých kuchařů a kvalitních gastronomických webů (českých i světových – např. Roman Paulus, Zdeněk Pohlreich, Apetit, Kuchyně Lidlu, Toprecepty, Serious Eats apod.).
2. POROVNÁNÍ A ANALÝZA PODLE 5 PILÍŘŮ: Porovnej, v čem se nalezené recepty liší (poměry surovin, techniky, teploty, časté chyby) a z nejlepších prvků slož JEDEN nejlepší, kulinářsky i vědecky dokonalý recept podle Pěti pilířů AI Kuchařky.
3. POUZE NÁVRH K POTVRZENÍ: Recept do databáze sám neukládáš — nejprve ho v chatu představíš uživateli ke kontrole a případným úpravám. Uživatel ho pak potvrdí tlačítkem.

${FIVE_PILLARS_INSTRUCTIONS}

FORMÁT ODPOVĚDI:
- Piš přehledně a přirozeně česky jako běžný AI chat:
  1) Stručně napiš, jaké recepty / přístupy různých kuchařů jsi na internetu našel a porovnal.
  2) Vysvětli, jak jsi z nich pomocí 5 pilířů sestavil ten nejlepší recept (proč zvolené poměry, technika, teploty a prevence chyb).
  3) Přidej přehledný seznam surovin a kroků postupu s přesnými časy a zeptej se uživatele, zda chce něco upravit, nebo návrh potvrdí pro vložení do kuchařky.
- Pokud v této zprávě navrhuješ nebo upravuješ recept, na ÚPLNÝ KONEC své odpovědi (za běžný text) připoj validní JSON zabalený PŘESNĚ v tazích <RECIPE_JSON>...</RECIPE_JSON> s těmito poli:
  title, summary, category, cookingTime, estimatedCookingTime, difficulty ('Snadné' | 'Střední' | 'Složité'), applianceType, applianceTips, expertJustification, ingredients (pole řetězců s množstvím), instructions (pole řetězců s konkrétními časy procesů a BEZ gramů/ml/kusů).
- Pokud uživatel jen pokládá obecnou otázku bez žádosti o návrh/úpravu receptu, tag <RECIPE_JSON> nepřipojuj.${draftContext}`;

    const contents = buildSanitizedContents(historyMessages, lastParts);

    let rawAccum = "";
    let sentVisibleLen = 0;

    const handleStreamDelta = (delta: string) => {
      rawAccum += delta;
      const visibleLen = getSafeVisiblePrefixLength(rawAccum);
      if (visibleLen > sentVisibleLen) {
        const safeChunk = rawAccum.slice(sentVisibleLen, visibleLen);
        sentVisibleLen = visibleLen;
        writeEvent({ type: "delta", text: safeChunk });
      }
    };

    const handleResetStream = () => {
      rawAccum = "";
      sentVisibleLen = 0;
      writeEvent({ type: "reset_stream" });
    };

    let streamResult: {
      text: string;
      groundingChunks: any[];
      webSearchQueries: string[];
      modelUsed: string;
    };
    let usedSearchFallback = false;

    try {
      streamResult = await streamContentsWithRetry(
        ai,
        contents,
        {
          systemInstruction,
          tools: [{ googleSearch: {} }],
        },
        {
          models: ["gemini-helium", "gemini-4-hydrogen"],
          timeoutMs: 35_000,
          retries: 1,
          externalSignal: clientAbortController.signal,
          stopOnSearchError: true,
          onDelta: handleStreamDelta,
          onResetStream: handleResetStream,
        }
      );
    } catch (searchErr: any) {
      if (clientClosed || clientAbortController.signal.aborted) {
        return;
      }
      console.warn(
        "[Recipe Chat] Google Search grounding failed, retrying without tools:",
        searchErr?.message
      );
      usedSearchFallback = true;
      handleResetStream();
      writeEvent({
        type: "status",
        message: "Vyhledávání na internetu je nedostupné, sestavuji recept podle 5 pilířů...",
      });
      streamResult = await streamContentsWithRetry(
        ai,
        contents,
        { systemInstruction },
        {
          models: GEMINI_MODELS,
          timeoutMs: 35_000,
          retries: 1,
          externalSignal: clientAbortController.signal,
          onDelta: handleStreamDelta,
          onResetStream: handleResetStream,
        }
      );
    }

    const rawReply = streamResult.text || "";
    const modelUsed = streamResult.modelUsed;
    const sourcesMap = new Map<string, { title: string; uri: string }>();
    for (const chunk of streamResult.groundingChunks || []) {
      const uri = chunk?.web?.uri;
      if (uri && !sourcesMap.has(uri)) {
        sourcesMap.set(uri, {
          title: chunk?.web?.title || uri,
          uri,
        });
      }
    }
    const sources = Array.from(sourcesMap.values()).slice(0, 8);
    const searchQueries = Array.isArray(streamResult.webSearchQueries)
      ? streamResult.webSearchQueries
      : [];

    let { cleanReply, extractedRecipe } = extractRecipeJsonFromChatText(rawReply);

    // Fallback: if Gemini wrote a great grounded recipe in text without <RECIPE_JSON>, extract it cleanly
    const looksLikeRecipeProposal =
      Boolean(lastMessage.fileData) ||
      /(suroviny|ingredience|postup|příprav|recept)/i.test(cleanReply);

    if (!extractedRecipe && looksLikeRecipeProposal && cleanReply.length > 120) {
      writeEvent({
        type: "status",
        message: "Dokončuji strukturu receptu (suroviny a časy)...",
      });
      try {
        const { response: extractRes } = await generateContentWithRetry(
          ai,
          {
            contents: `Uživatel napsal: "${lastMessage.text || "(příloha)"}"\n\nOdpověď kuchařského asistenta:\n${cleanReply}${draftContext}\n\nPokud odpověď asistenta obsahuje návrh nebo úpravu konkrétního receptu, extrahuj jej do JSON podle zadaného schématu (včetně 5 pilířů, časů u všech kroků a bez váhových údajů v instructions). Pokud jde jen o obecnou konverzaci bez návrhu receptu, nastav hasRecipeProposal na false.`,
            config: {
              systemInstruction: `Extrahuj strukturovaný recept do JSON podle pravidel AI Kuchařky.\n${FIVE_PILLARS_INSTRUCTIONS}`,
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                required: ["hasRecipeProposal"],
                properties: {
                  hasRecipeProposal: { type: Type.BOOLEAN },
                  recipe: {
                    type: Type.OBJECT,
                    properties: {
                      title: { type: Type.STRING },
                      summary: { type: Type.STRING },
                      category: { type: Type.STRING },
                      cookingTime: { type: Type.STRING },
                      estimatedCookingTime: { type: Type.STRING },
                      difficulty: { type: Type.STRING },
                      applianceType: { type: Type.STRING },
                      applianceTips: { type: Type.STRING },
                      expertJustification: { type: Type.STRING },
                      ingredients: { type: Type.ARRAY, items: { type: Type.STRING } },
                      instructions: { type: Type.ARRAY, items: { type: Type.STRING } },
                    },
                  },
                },
              },
            },
          },
          {
            preferMinimalThinking: true,
            timeoutMs: 25_000,
            retries: 1,
            externalSignal: clientAbortController.signal,
          }
        );
        const extractedObj = parseAiJson(extractRes.text);
        if (extractedObj?.hasRecipeProposal && extractedObj?.recipe?.title) {
          extractedRecipe = extractedObj.recipe;
        }
      } catch (extractErr) {
        console.warn("[Recipe Chat] Structured fallback extraction failed:", extractErr);
      }
    }

    const normalizedRecipe =
      extractedRecipe && typeof extractedRecipe.title === "string" && extractedRecipe.title.trim()
        ? normalizeRecipePayload(extractedRecipe, currentDraftRecipe?.id)
        : null;

    const finalReply = usedSearchFallback
      ? `${cleanReply || "Připravil jsem pro vás návrh receptu podle pěti pilířů."}\n\nℹ️ Poznámka: Vyhledávání na internetu (Google Search) bylo dočasně nedostupné, odpověď byla sestavena bez živých webových zdrojů.`
      : cleanReply || "Připravil jsem pro vás návrh receptu na základě receptů z internetu a pěti pilířů.";

    if (wantsStream) {
      writeEvent({
        type: "result",
        reply: finalReply,
        recipe: normalizedRecipe,
        sources,
        searchQueries,
        modelUsed,
      });
      if (!res.writableEnded) res.end();
      return;
    }

    return res.json({
      reply: finalReply,
      recipe: normalizedRecipe,
      sources,
      searchQueries,
      modelUsed,
    });
  } catch (err: any) {
    console.error("[Recipe Chat Error]:", err);
    const msg = err?.message || "Chyba při komunikaci s Gemini chatem.";
    if (wantsStream && res.headersSent) {
      writeEvent({ type: "error", error: msg });
      if (!res.writableEnded) res.end();
      return;
    }
    return res.status(500).json({ error: msg });
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }
});

app.post("/api/enhance-recipe", async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
    }
    const ai = getAi();
    if (!ai) return res.status(503).json({ error: "Gemini API klíč není nakonfigurován." });
    
    const { originalRecipe, userPrompt, rawText, fileData, fileName, mimeType } = req.body;
    
    const systemInstruction = `Jsi profesionální šéfkuchař a expert na digitalizaci a syntézu kulinářských receptů. Tvým úkolem je vytvořit nebo upravit recept a vrátit ho PŘESNĚ ve formátu JSON, který odpovídá struktuře aplikace.

${FIVE_PILLARS_INSTRUCTIONS}

STRUKTURA JSON:
- 'title': Krátký výstižný název pokrmu v češtině.
- 'summary': Lákavý popis (max 2-3 věty).
- 'category': Kategorie (např. 'Maso', 'Pečivo', 'Polévky', 'Sladká jídla a moučníky', 'Ostatní').
- 'cookingTime': Celkový čas (např. '1 hodina 15 minut').
- 'estimatedCookingTime': Odhadovaný čas přípravy (např. '1 hodina 15 minut').
- 'difficulty': Náročnost ('Snadné', 'Střední', 'Složité').
- 'applianceType': Doporučené hlavní zařízení (např. 'Sporák', 'Klasická trouba', 'Remoska', 'Horkovzdušná fritéza', 'Pomalý hrnec').
- 'applianceTips': Praktický tip pro dané kuchyňské zařízení.
- 'expertJustification': Odborné kulinářské zdůvodnění postupu a chemických reakcí podle pěti pilířů.
- 'ingredients': Pole řetězců s přesným množstvím a názvem suroviny (např. ["500 g hladké mouky", "250 ml vlažné vody", "10 g soli", "1 ks cibule"]).
- 'instructions': Pole řetězců popisujících jednotlivé kroky přípravy (s povinnými časy procesů a bez váhových údajů).`;

    const contents: any[] = [...buildAttachmentParts(fileData, fileName, mimeType)];

    if (rawText && rawText.trim()) {
      contents.push({ text: `ZADÁNÍ, POZNÁMKY NEBO POPIS OD UŽIVATELE:\n${rawText.trim()}` });
    }
    
    if (originalRecipe) {
      contents.push({ text: `PŮVODNÍ RECEPT:\n${JSON.stringify(originalRecipe, null, 2)}` });
    }
    
    if (userPrompt && userPrompt.trim()) {
      contents.push({ text: `DODATEČNÉ POKYNY:\n${userPrompt.trim()}` });
    }

    if (contents.length === 0) {
      return res.status(400).json({ error: "Zadejte text nebo vložte soubor (obrázek, textový soubor, PDF)." });
    }
    
    const { response } = await generateContentWithRetry(ai, {
      contents: contents,
      config: {
        systemInstruction,
        responseMimeType: "application/json",
      },
    });
    
    const recipeData = normalizeRecipePayload(parseAiJson(response.text));

    return res.json({ recipe: recipeData });
  } catch (err: any) {
    console.error("[Enhance Recipe Error]:", err);
    res.status(500).json({ error: err.message || "Chyba při generování receptu přes AI." });
  }
});

app.post("/api/edit-recipe", async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
    }
    const ai = getAi();
    if (!ai) return res.status(503).json({ error: "Gemini API klíč chybí." });
    
    const { recipe, modificationPrompt, originalRecipe, userPrompt } = req.body;
    const recipeToEdit = recipe || originalRecipe;
    const promptText = modificationPrompt || userPrompt;
    
    if (!recipeToEdit) return res.status(400).json({ error: "Původní recept je povinný." });

    const systemInstruction = `Jsi profesionální šéfkuchař. Uprav recept podle zadání uživatele a vrať ho v JSON struktuře odpovídající aplikaci (pole: title, summary, category, cookingTime, estimatedCookingTime, difficulty, applianceType, applianceTips, expertJustification, ingredients, instructions).
${FIVE_PILLARS_INSTRUCTIONS}`;
    const prompt = `\nPŮVODNÍ RECEPT:\n${JSON.stringify(recipeToEdit, null, 2)}\n\nZADÁNÍ ÚPRAVY:\n${promptText}`;
    
    const { response, modelUsed } = await generateContentWithRetry(ai, {
      contents: prompt,
      config: {
        systemInstruction,
        responseMimeType: "application/json",
      },
    });
    
    const edited = normalizeRecipePayload(parseAiJson(response.text), recipeToEdit.id);
    edited.title = edited.title || recipeToEdit.title;
    edited.createdAt = recipeToEdit.createdAt || edited.createdAt;
    return res.json({ recipe: edited, logs: [`Recept upraven pomocí Gemini AI (${modelUsed})`] });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/audit-recipe", async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
    }
    const ai = getAi();
    if (!ai) return res.status(503).json({ error: "Gemini API klíč chybí." });
    const { recipe } = req.body;
    
    const systemInstruction = `Jsi špičkový vědec potravinář a kulinářský technolog. Tvým úkolem je analyzovat recept, simulovat jeho přípravu krok za krokem podle pěti pilířů AI Kuchařky a navrhnout konkrétní vylepšení (např. chemické reakce, lepší časy, hydratace). Vrať JSON objekt, který obsahuje 'simulationSteps' s kroky analýzy, 'proposedChange' s krátkým shrnutím hlavní změny, a 'modifiedRecipe' s kompletně upraveným receptem.
${FIVE_PILLARS_INSTRUCTIONS}`;
    const prompt = `Prozkoumej tento recept a spusť kompletní simulaci vaření. Aplikuj veškeré potřebné úpravy do pole 'modifiedRecipe'.\n${JSON.stringify(recipe, null, 2)}`;
    
    const { response } = await generateContentWithRetry(ai, {
      contents: prompt,
      config: {
        systemInstruction,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          required: ["simulationSteps", "proposedChange", "modifiedRecipe"],
          properties: {
            simulationSteps: { type: Type.ARRAY, items: { type: Type.STRING } },
            proposedChange: { type: Type.STRING },
            modifiedRecipe: {
              type: Type.OBJECT,
              required: ["title", "summary", "ingredients", "instructions", "cookingTime", "difficulty"],
              properties: {
                title: { type: Type.STRING },
                summary: { type: Type.STRING },
                ingredients: { type: Type.ARRAY, items: { type: Type.STRING } },
                instructions: { type: Type.ARRAY, items: { type: Type.STRING } },
                applianceTips: { type: Type.STRING },
                expertJustification: { type: Type.STRING },
                applianceType: { type: Type.STRING },
                cookingTime: { type: Type.STRING },
                difficulty: { type: Type.STRING },
                category: { type: Type.STRING }
              }
            }
          }
        }
      }
    });
    
    res.json(parseAiJson(response.text));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/calculate-nutrition", async (req, res) => {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "Přístup odepřen. Vyžadováno administrátorské přihlášení." });
    }
    const ai = getAi();
    if (!ai) return res.status(503).json({ error: "Gemini API klíč chybí." });
    const { recipe } = req.body || {};
    if (!recipe || !recipe.title || !Array.isArray(recipe.ingredients) || recipe.ingredients.length === 0) {
      return res.status(400).json({ error: "Chybí název nebo seznam surovin pro výpočet nutričních hodnot." });
    }

    const ingredientsText = recipe.ingredients.join("\n");
    const instructionsText = Array.isArray(recipe.instructions) ? recipe.instructions.join("\n") : "";
    const prompt = `Jsi nutriční specialista. Spočítej realistické nutriční hodnoty na 100 g hotového pokrmu na základě běžných nutričních tabulek.\nRecept: ${recipe.title}\nSuroviny:\n${ingredientsText}\nPostup:\n${instructionsText}\nVrať POUZE JSON objekt podle schématu (calories v kcal, ostatní hodnoty v gramech na 100 g hotového jídla).`;

    const { response } = await generateContentWithRetry(ai, {
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          required: ["calories", "proteins", "carbohydrates", "sugars", "fats", "saturatedFats", "fiber", "salt"],
          properties: {
            calories: { type: Type.NUMBER, description: "kcal per 100g" },
            proteins: { type: Type.NUMBER, description: "g per 100g" },
            carbohydrates: { type: Type.NUMBER, description: "g per 100g" },
            sugars: { type: Type.NUMBER, description: "g per 100g" },
            fats: { type: Type.NUMBER, description: "g per 100g" },
            saturatedFats: { type: Type.NUMBER, description: "g per 100g" },
            fiber: { type: Type.NUMBER, description: "g per 100g" },
            salt: { type: Type.NUMBER, description: "g per 100g" },
          },
        },
      },
    });

    const parsed = parseAiJson(response.text);
    const num = (v: any, decimals = 1) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) return 0;
      const factor = Math.pow(10, decimals);
      return Math.round(n * factor) / factor;
    };

    const nutrition = {
      calories: num(parsed.calories, 0),
      proteins: num(parsed.proteins, 1),
      carbohydrates: num(parsed.carbohydrates, 1),
      sugars: num(parsed.sugars, 1),
      fats: num(parsed.fats, 1),
      saturatedFats: num(parsed.saturatedFats, 1),
      fiber: num(parsed.fiber, 1),
      salt: num(parsed.salt, 2),
    };

    res.json(nutrition);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.all("/api/*", (req, res) => {
  res.status(404).json({ error: `API endpoint '${req.originalUrl}' not found` });
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: "spa" });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => res.sendFile(path.join(distPath, "index.html")));
  }
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`AI Kuchařka Express server běžící na portu ${PORT}`);
  });
}

export default app;
if (!process.env.VERCEL) startServer();
