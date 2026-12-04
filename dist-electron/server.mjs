import { createRequire } from 'module'; const require = createRequire(import.meta.url);

// server.ts
import "dotenv/config";
import express from "express";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";

// src/lib/geminiResilience.ts
var PRIMARY_TEXT_MODEL = "gemini-4-hydrogen";
var FALLBACK_TEXT_MODEL = "gemini-3.1-flash-lite";
var PRIMARY_EMBEDDING_MODEL = "gemini-embedding-001";
var RETRYABLE_HTTP = /* @__PURE__ */ new Set([408, 429, 500, 502, 503, 504]);
var FALLBACK_HTTP = /* @__PURE__ */ new Set([404, 429, 503, 504]);
function tryExtractNestedError(input) {
  const start = input.indexOf("{");
  const end = input.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(input.slice(start, end + 1));
    const inner = parsed.error ?? parsed;
    let retryDelaySec;
    const details = parsed.error?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (typeof d?.retryDelay === "string") {
          const m = /^(\d+(?:\.\d+)?)s$/i.exec(d.retryDelay.trim());
          if (m) retryDelaySec = Math.ceil(Number(m[1]));
        }
      }
    }
    return {
      code: typeof inner.code === "number" ? inner.code : void 0,
      message: typeof inner.message === "string" ? inner.message : void 0,
      status: typeof inner.status === "string" ? inner.status : void 0,
      retryDelaySec
    };
  } catch {
    return null;
  }
}
function parseRetryAfterSeconds(headerVal) {
  if (!headerVal) return void 0;
  const trimmed = headerVal.trim();
  const num = Number(trimmed);
  if (Number.isFinite(num) && num >= 0) {
    return Math.ceil(num);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = Math.ceil((dateMs - Date.now()) / 1e3);
    return delta > 0 ? delta : 1;
  }
  return void 0;
}
function parseGeminiError(err, overrideStatus) {
  const obj = typeof err === "object" && err !== null ? err : {};
  const rawMessage = err instanceof Error ? err.message : typeof obj.message === "string" ? obj.message : typeof err === "string" ? err : "Unexpected AI request error.";
  const nested = tryExtractNestedError(rawMessage);
  let httpStatus = (typeof overrideStatus === "number" && overrideStatus >= 400 ? overrideStatus : void 0) ?? (typeof obj.status === "number" && obj.status >= 400 ? obj.status : void 0) ?? (typeof obj.statusCode === "number" && obj.statusCode >= 400 ? obj.statusCode : void 0) ?? (typeof obj.code === "number" && obj.code >= 400 ? obj.code : void 0) ?? (typeof nested?.code === "number" && nested.code >= 400 ? nested.code : void 0) ?? 0;
  let grpcStatus = nested?.status || (typeof obj.status === "string" ? obj.status : "") || "";
  const combinedLower = `${rawMessage} ${nested?.message || ""} ${grpcStatus}`.toLowerCase();
  if (!httpStatus) {
    if (/\b503\b|unavailable|high demand|overloaded|service unavailable/.test(combinedLower)) {
      httpStatus = 503;
      if (!grpcStatus) grpcStatus = "UNAVAILABLE";
    } else if (/\b429\b|resource_exhausted|quota|rate limit|too many requests/.test(combinedLower)) {
      httpStatus = 429;
      if (!grpcStatus) grpcStatus = "RESOURCE_EXHAUSTED";
    } else if (/\b504\b|deadline_exceeded|timed out|timeout/.test(combinedLower)) {
      httpStatus = 504;
      if (!grpcStatus) grpcStatus = "DEADLINE_EXCEEDED";
    } else if (/\b502\b|bad gateway/.test(combinedLower)) {
      httpStatus = 502;
    } else if (/\b403\b|permission_denied/.test(combinedLower)) {
      httpStatus = 403;
      if (!grpcStatus) grpcStatus = "PERMISSION_DENIED";
    } else if (/\b401\b|unauthenticated|invalid.*pin/.test(combinedLower)) {
      httpStatus = 401;
    } else if (/\b404\b|not_found|model.*not found|is not supported/.test(combinedLower)) {
      httpStatus = 404;
      if (!grpcStatus) grpcStatus = "NOT_FOUND";
    } else if (/\b400\b|api_key_invalid|invalid_argument/.test(combinedLower)) {
      httpStatus = 400;
    } else {
      httpStatus = 500;
    }
  }
  const networkTransient = /econnreset|etimedout|eai_again|fetch failed|networkerror|failed to fetch|socket hang up|aborted/.test(
    combinedLower
  );
  const retryable = RETRYABLE_HTTP.has(httpStatus) || /unavailable|resource_exhausted|deadline_exceeded|high demand|overloaded/.test(combinedLower) || networkTransient;
  const shouldFallbackModel = FALLBACK_HTTP.has(httpStatus) || /unavailable|resource_exhausted|not_found|high demand|overloaded|model.*not.*found/.test(combinedLower);
  const retryAfterSec = obj.retryAfterSec ?? nested?.retryDelaySec ?? (httpStatus === 429 ? 10 : httpStatus === 503 || httpStatus === 504 ? 5 : void 0);
  let userMessage;
  if (httpStatus === 503 || grpcStatus === "UNAVAILABLE" || /high demand/.test(combinedLower)) {
    userMessage = "Gemini is temporarily experiencing high demand (503). Automatic retries completed \u2014 please try again in a few seconds.";
  } else if (httpStatus === 429 || grpcStatus === "RESOURCE_EXHAUSTED") {
    userMessage = "Gemini quota or rate limit reached (429). Wait a few seconds before retrying, or verify your tier in Settings > Secrets.";
  } else if (httpStatus === 504 || grpcStatus === "DEADLINE_EXCEEDED") {
    userMessage = "Gemini timed out waiting for a response (504). Please retry.";
  } else if (httpStatus === 401 || httpStatus === 403 || /api_key_invalid|permission_denied/.test(combinedLower)) {
    userMessage = nested?.message || "AI request was rejected due to missing permissions or invalid API key/PIN. Check Settings > Secrets.";
  } else if (httpStatus === 404) {
    userMessage = nested?.message || "Requested Gemini model was not found (404).";
  } else if (networkTransient) {
    userMessage = "Temporary network error reaching Gemini. Please retry.";
  } else {
    userMessage = nested?.message || rawMessage;
  }
  return {
    httpStatus,
    grpcStatus: grpcStatus || (httpStatus === 503 ? "UNAVAILABLE" : httpStatus === 429 ? "RESOURCE_EXHAUSTED" : "ERROR"),
    rawMessage,
    userMessage,
    retryable,
    shouldFallbackModel,
    retryAfterSec
  };
}
function getTextModelChain(preferredModel) {
  const seen = /* @__PURE__ */ new Set();
  const chain = [];
  for (const m of [preferredModel?.trim(), PRIMARY_TEXT_MODEL, FALLBACK_TEXT_MODEL]) {
    if (m && !seen.has(m)) {
      seen.add(m);
      chain.push(m);
    }
  }
  return chain;
}
async function withModelRetryAndFallback(options) {
  const {
    models,
    invoke,
    maxAttemptsPerModel = 3,
    baseDelayMs = 550,
    maxDelayMs = 6e3,
    signal,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    onRetry
  } = options;
  let lastErr;
  let totalAttempts = 0;
  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const model = models[mIdx];
    const hasNextModel = mIdx < models.length - 1;
    const attemptsForThisModel = mIdx === 0 ? maxAttemptsPerModel : Math.min(2, maxAttemptsPerModel);
    for (let attempt = 1; attempt <= attemptsForThisModel; attempt++) {
      if (signal?.aborted) {
        throw new Error("Request aborted.");
      }
      totalAttempts += 1;
      try {
        const result = await invoke(model, attempt);
        return { result, modelUsed: model, attempts: totalAttempts };
      } catch (err) {
        lastErr = err;
        const parsed = parseGeminiError(err);
        if (!parsed.retryable && !(parsed.httpStatus === 404 && hasNextModel)) {
          throw err;
        }
        const isLastAttemptOnModel = attempt >= attemptsForThisModel;
        if (isLastAttemptOnModel) {
          if (hasNextModel && parsed.shouldFallbackModel) {
            break;
          }
          throw err;
        }
        const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
        const jitter = Math.floor(Math.random() * 250);
        const hintedMs = typeof parsed.retryAfterSec === "number" && parsed.retryAfterSec > 0 ? Math.min(maxDelayMs, parsed.retryAfterSec * 1e3) : 0;
        const delayMs = Math.max(expDelay + jitter, hintedMs ? Math.min(hintedMs, 2500) : 0);
        onRetry?.({ model, attempt, delayMs, parsed });
        await sleep(delayMs);
      }
    }
  }
  throw lastErr;
}

// src/server/geminiHandlers.ts
var ALLOWED_PROXY_ENDPOINTS = /* @__PURE__ */ new Set([
  `${PRIMARY_TEXT_MODEL}:generateContent`,
  `${FALLBACK_TEXT_MODEL}:generateContent`,
  "gemini-3.8-flash:generateContent",
  "gemini-3.5-transcribe:generateContent",
  `${PRIMARY_EMBEDDING_MODEL}:embedContent`,
  `${PRIMARY_EMBEDDING_MODEL}:batchEmbedContents`,
  "gemini-embedding-2:embedContent",
  "gemini-embedding-2:batchEmbedContents"
]);
var ALLOWED_OCR_MIMES = /* @__PURE__ */ new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json"
]);
var ALLOWED_AUDIO_MIMES = /* @__PURE__ */ new Set([
  "audio/webm",
  "audio/mp4",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/wave",
  "audio/x-wav",
  "audio/ogg",
  "audio/aac",
  "audio/x-m4a",
  "audio/m4a"
]);
var BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;
function normalizeMimeType(raw) {
  return raw.split(";")[0].trim().toLowerCase();
}
function sanitizeBase64Payload(raw) {
  if (typeof raw !== "string") {
    return { ok: false, status: 400, error: "base64Data must be a string." };
  }
  const stripped = raw.replace(/\s+/g, "");
  if (!stripped) {
    return { ok: false, status: 400, error: "base64Data is required." };
  }
  if (stripped.length > 108e5) {
    return { ok: false, status: 413, error: "Attachment exceeds 8MB limit." };
  }
  if (stripped.length % 4 !== 0 || !BASE64_REGEX.test(stripped)) {
    return { ok: false, status: 400, error: "Invalid base64 encoding." };
  }
  return { ok: true, data: stripped };
}
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
function l2Normalize(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0) return vec;
  return vec.map((v) => v / norm);
}
function decodeBase64Utf8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}
function jsonResponse(body, status = 200, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders
    }
  });
}
function errorJsonResponse(err, fallbackMessage) {
  const parsed = parseGeminiError(err);
  const status = parsed.httpStatus >= 400 && parsed.httpStatus <= 599 ? parsed.httpStatus : 500;
  const headers = {};
  if (parsed.retryable && parsed.retryAfterSec) {
    headers["Retry-After"] = String(parsed.retryAfterSec);
  }
  return jsonResponse(
    {
      error: parsed.userMessage || fallbackMessage,
      code: status,
      status: parsed.grpcStatus,
      retryable: parsed.retryable,
      retryAfterSec: parsed.retryAfterSec
    },
    status,
    headers
  );
}
async function callGeminiRest(actionPath, payload, apiKey, fetchImpl) {
  const res = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${actionPath}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
        "User-Agent": "aistudio-build"
      },
      body: JSON.stringify(payload)
    }
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const parsed = parseGeminiError(errText, res.status);
    const retryAfter = parseRetryAfterSeconds(res.headers.get("retry-after"));
    const err = new Error(parsed.userMessage || errText || `Gemini error ${res.status}`);
    err.status = res.status;
    err.retryAfterSec = retryAfter ?? parsed.retryAfterSec;
    throw err;
  }
  return res;
}
async function callGenerateJson(params) {
  const {
    models,
    systemInstruction,
    contents,
    responseSchema,
    apiKey,
    fetchImpl,
    maxAttemptsPerModel = 3,
    baseDelayMs = 600
  } = params;
  const { result: res } = await withModelRetryAndFallback({
    models,
    maxAttemptsPerModel,
    baseDelayMs,
    invoke: (model) => callGeminiRest(
      `${model}:generateContent`,
      {
        system_instruction: { parts: [{ text: systemInstruction }] },
        contents,
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema
        }
      },
      apiKey,
      fetchImpl
    )
  });
  const data = await res.json();
  const text = (data.candidates?.[0]?.content?.parts?.[0]?.text ?? "{}").trim();
  return JSON.parse(text);
}
var clarificationSchema = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      id: { type: "STRING" },
      kind: { type: "STRING" },
      targetSnippet: { type: "STRING" },
      question: { type: "STRING" },
      reason: { type: "STRING" },
      recommendedOptionId: { type: "STRING" },
      options: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            id: { type: "STRING" },
            label: { type: "STRING" },
            action: { type: "STRING" },
            replacementText: { type: "STRING" }
          },
          required: ["id", "label", "action"]
        }
      }
    },
    required: ["id", "kind", "targetSnippet", "question", "reason", "options"]
  }
};
var suggestedAdditionsSchema = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      id: { type: "STRING" },
      category: { type: "STRING" },
      title: { type: "STRING" },
      contentToAdd: { type: "STRING" },
      reason: { type: "STRING" }
    },
    required: ["id", "category", "title", "contentToAdd", "reason"]
  }
};
async function handleGeminiRequest(req, options = {}) {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }
  const expectedPin = options.accessPin?.trim();
  if (expectedPin && !options.skipPinCheck) {
    const pinHeader = req.headers.get("x-dropkeep-pin") || "";
    const authHeader = req.headers.get("authorization") || "";
    const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
    const provided = pinHeader || bearer;
    if (!provided || !constantTimeEqual(provided, expectedPin)) {
      return jsonResponse({ error: "Invalid or missing DropKeep access PIN." }, 401);
    }
  }
  const apiKey = options.apiKey?.trim();
  if (!apiKey) {
    return jsonResponse({ error: "GEMINI_API_KEY is not configured on the server." }, 500);
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const textModelChain = getTextModelChain(options.preferredTextModel);
  const url = new URL(req.url, "http://localhost");
  const routePath = (url.searchParams.get("path") || url.pathname).replace(/^\/?api\/gemini\/?/, "").replace(/^\/+/, "");
  const rawBody = await req.text();
  if (rawBody.length > 105e5) {
    return jsonResponse({ error: "Payload exceeds 10MB limit." }, 413);
  }
  let body = {};
  if (rawBody.trim()) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: "Invalid JSON request body." }, 400);
    }
  }
  if (routePath === "format") {
    try {
      const {
        title,
        content,
        folder,
        tags,
        isLocked,
        existingFolders,
        userGuidance,
        attachmentContext
      } = body;
      if (isLocked === true) {
        return jsonResponse({ error: "Cannot run AI formatting on an Exact Text Locked note." }, 400);
      }
      if (typeof content !== "string" || !content.trim()) {
        return jsonResponse({ error: "Note content is required." }, 400);
      }
      const folderList = Array.isArray(existingFolders) ? existingFolders.join(", ") : "Inbox";
      const prompt = [
        "Reorganize and clean up this personal note into crisp, structured Markdown.",
        "STRICT RULES:",
        "1. Preserve 100% of factual details: URLs, numbers, commands, code snippets, names, dates, prices, and caveats.",
        "2. Use clean Markdown: ## section headings where helpful, bullet lists, and - [ ] checkboxes for actionable tasks or shopping/todo items.",
        "3. NEVER silently delete ambiguous, outdated-looking, duplicate-looking, or potentially risky lines, nor rewrite uncertain abbreviations/values without permission.",
        "   Instead, keep uncertain text intact inside `formattedContent` and add an entry to `clarificationQuestions` asking the user before deleting or changing it:",
        '   - `kind`: "delete" | "change" | "merge"',
        "   - `targetSnippet`: EXACT verbatim substring copied from `formattedContent` that the question applies to.",
        '   - `options`: 2-3 clear options where `action` is strictly one of "keep", "apply_change", or "delete" (include `replacementText` when action is "apply_change").',
        "   If nothing is uncertain or destructive, return an empty array `[]` for `clarificationQuestions`.",
        "4. `suggestedAdditions`: Provide 0 to 4 genuinely helpful suggestions of information, missing context, next steps, verification checks, or reference fields the user could add to make this note more complete.",
        '   - `category`: strictly one of "missing-detail" | "next-step" | "reference" | "checklist" | "warning".',
        "   - `contentToAdd`: clean Markdown ready to append (use placeholders like `<port>` or `<owner>` instead of inventing private details).",
        "   Do NOT insert `suggestedAdditions` into `formattedContent` automatically \u2014 keep them opt-in.",
        `5. Prefer an existing folder or subfolder from [${folderList}] if appropriate, or suggest a concise hierarchical path like "Parent/Subfolder" (max 2 levels) using title case.`,
        typeof userGuidance === "string" && userGuidance.trim() ? `6. USER GUIDANCE FOR THIS PASS: ${userGuidance.trim().slice(0, 1200)}` : "",
        typeof attachmentContext === "string" && attachmentContext.trim() ? `Attachment OCR/captions context:
${attachmentContext.trim().slice(0, 4e3)}` : "",
        "",
        `Current title: ${typeof title === "string" ? title : ""}`,
        `Current folder: ${typeof folder === "string" ? folder : "Inbox"}`,
        `Current tags: ${Array.isArray(tags) ? tags.join(", ") : ""}`,
        "",
        "Original note content:",
        content.slice(0, 24e3)
      ].filter(Boolean).join("\n");
      const parsed = await callGenerateJson({
        models: textModelChain,
        systemInstruction: "You are DropKeep, a meticulous personal knowledge organizer. Never delete or alter uncertain note content without asking via clarificationQuestions. Return valid JSON matching the schema.",
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        responseSchema: {
          type: "OBJECT",
          properties: {
            title: { type: "STRING" },
            formattedContent: { type: "STRING" },
            suggestedFolder: { type: "STRING" },
            suggestedTags: { type: "ARRAY", items: { type: "STRING" } },
            summary: { type: "STRING" },
            clarificationQuestions: clarificationSchema,
            suggestedAdditions: suggestedAdditionsSchema
          },
          required: [
            "title",
            "formattedContent",
            "suggestedFolder",
            "suggestedTags",
            "summary",
            "clarificationQuestions",
            "suggestedAdditions"
          ]
        },
        apiKey,
        fetchImpl
      });
      return jsonResponse(parsed);
    } catch (err) {
      return errorJsonResponse(err, "Failed to format note with Gemini.");
    }
  }
  if (routePath === "clean-all") {
    try {
      const { notes, existingFolders, userGuidance } = body;
      if (!Array.isArray(notes) || notes.length === 0) {
        return jsonResponse({ error: "At least one unlocked note is required." }, 400);
      }
      const unlockedBatch = notes.filter((n) => n && typeof n.id === "string" && !n.isLocked && !n.isEncrypted).slice(0, 10).map((n) => ({
        id: n.id,
        title: typeof n.title === "string" ? n.title.slice(0, 240) : "",
        folder: typeof n.folder === "string" ? n.folder : "Inbox",
        tags: Array.isArray(n.tags) ? n.tags.slice(0, 12) : [],
        content: typeof n.content === "string" ? n.content.slice(0, 8e3) : ""
      })).filter((n) => n.title.trim() || n.content.trim());
      if (unlockedBatch.length === 0) {
        return jsonResponse({ items: [] });
      }
      const validIds = new Set(unlockedBatch.map((n) => n.id));
      const folderList = Array.isArray(existingFolders) ? existingFolders.join(", ") : "Inbox";
      const prompt = [
        "Clean, structure, and enrich each of these unlocked personal notes into crisp Markdown.",
        "STRICT RULES:",
        "1. Return one item per input note with the exact matching `noteId`.",
        "2. Preserve 100% of factual details: URLs, numbers, commands, code snippets, names, dates, prices, and caveats.",
        "3. Normalize messy spacing, convert plain action lists into `- [ ]` checklists, organize sections with `##` headings, and give untitled notes a concise accurate `cleanedTitle`.",
        "4. NEVER silently delete ambiguous, outdated-looking, duplicate lines, completed items you are unsure about pruning, or uncertain rewrites.",
        "   Instead, leave uncertain content inside `cleanedContent` and add a question to `clarificationQuestions`:",
        '   - `kind`: "delete" | "change" | "merge"',
        "   - `targetSnippet`: EXACT verbatim substring present in `cleanedContent`.",
        '   - `options`: 2-3 choices with `action` set to "keep", "apply_change" (with `replacementText`), or "delete".',
        "5. Populate `suggestedAdditions` (0-3 concise, genuinely useful opt-in additions per note \u2014 missing details, follow-up checklist steps, or warnings; use placeholders rather than inventing private data). Do NOT auto-insert these into `cleanedContent`.",
        `6. Prefer existing folders from [${folderList}] or clean 2-level paths ("Parent/Subfolder") for \`suggestedFolder\`, plus up to 4 lowercase topic tags.`,
        typeof userGuidance === "string" && userGuidance.trim() ? `7. USER REFINEMENT GUIDANCE: ${userGuidance.trim().slice(0, 1200)}` : "",
        "",
        `Notes JSON:
${JSON.stringify(unlockedBatch)}`
      ].filter(Boolean).join("\n");
      const parsed = await callGenerateJson({
        models: textModelChain,
        systemInstruction: "You are DropKeep Batch Auto-Cleaner. Structure every note cleanly while asking permission via clarificationQuestions whenever unsure about deleting or modifying text, and proposing helpful opt-in suggestedAdditions. Return valid JSON matching the schema.",
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        responseSchema: {
          type: "OBJECT",
          properties: {
            items: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  noteId: { type: "STRING" },
                  cleanedTitle: { type: "STRING" },
                  cleanedContent: { type: "STRING" },
                  suggestedFolder: { type: "STRING" },
                  suggestedTags: { type: "ARRAY", items: { type: "STRING" } },
                  summary: { type: "STRING" },
                  clarificationQuestions: clarificationSchema,
                  suggestedAdditions: suggestedAdditionsSchema
                },
                required: [
                  "noteId",
                  "cleanedTitle",
                  "cleanedContent",
                  "suggestedFolder",
                  "suggestedTags",
                  "summary",
                  "clarificationQuestions",
                  "suggestedAdditions"
                ]
              }
            }
          },
          required: ["items"]
        },
        apiKey,
        fetchImpl,
        baseDelayMs: 650
      });
      const items = (parsed.items || []).filter(
        (it) => it && typeof it.noteId === "string" && validIds.has(it.noteId)
      );
      return jsonResponse({ items });
    } catch (err) {
      return errorJsonResponse(err, "Failed to auto-structure & clean notes with Gemini.");
    }
  }
  if (routePath === "classify-folder") {
    try {
      const { title, content, tags, existingFolders } = body;
      if (typeof content !== "string" && typeof title !== "string") {
        return jsonResponse({ error: "Note title or content is required." }, 400);
      }
      const folderList = Array.isArray(existingFolders) ? existingFolders.join(", ") : "Inbox";
      const prompt = [
        "Classify this personal note into the best folder or subfolder path.",
        "RULES:",
        `1. Reuse an existing folder/subfolder from [${folderList}] whenever it fits well.`,
        '2. If a dedicated subfolder makes the hierarchy noticeably clearer, suggest a clean 2-level path like "Work/Engineering", "Personal/Health", or "Reference/Snippets".',
        "3. Return up to 3 concise lowercase topic tags and an optional short title ONLY if the current title is empty.",
        "4. Never rewrite or modify the note text itself.",
        "",
        `Current title: ${typeof title === "string" ? title : ""}`,
        `Current tags: ${Array.isArray(tags) ? tags.join(", ") : ""}`,
        `Note text:
${String(content || "").slice(0, 3e3)}`
      ].join("\n");
      const parsed = await callGenerateJson({
        models: textModelChain,
        systemInstruction: "You are DropKeep auto-folder router. Return valid JSON matching the schema.",
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        responseSchema: {
          type: "OBJECT",
          properties: {
            suggestedFolder: { type: "STRING" },
            suggestedTags: { type: "ARRAY", items: { type: "STRING" } },
            suggestedTitle: { type: "STRING" },
            reason: { type: "STRING" }
          },
          required: ["suggestedFolder", "suggestedTags", "suggestedTitle", "reason"]
        },
        apiKey,
        fetchImpl
      });
      return jsonResponse(parsed);
    } catch (err) {
      return errorJsonResponse(err, "Failed to classify folder.");
    }
  }
  if (routePath === "organize") {
    try {
      const { notes, folders } = body;
      if (!Array.isArray(notes) || notes.length === 0) {
        return jsonResponse({ error: "At least one active note is required." }, 400);
      }
      const rawNotes = notes;
      const lockedIds = new Set(rawNotes.filter((n) => Boolean(n.isLocked)).map((n) => n.id));
      const ordered = [
        ...rawNotes.filter((n) => (n.folder || "Inbox") === "Inbox"),
        ...rawNotes.filter((n) => (n.folder || "Inbox") !== "Inbox")
      ].slice(0, 150);
      const chunks = [];
      for (let i = 0; i < ordered.length; i += 50) {
        chunks.push(ordered.slice(i, i + 50));
      }
      const folderStr = Array.isArray(folders) ? folders.join(", ") : "Inbox";
      const allMoves = [];
      const allMerges = [];
      const allLinks = [];
      for (const chunk of chunks) {
        const digestNotes = chunk.map((n) => ({
          id: n.id,
          title: n.title || "Untitled",
          folder: n.folder || "Inbox",
          tags: Array.isArray(n.tags) ? n.tags : [],
          isLocked: Boolean(n.isLocked),
          excerpt: String(n.content || "").slice(0, 600)
        }));
        const prompt = [
          "Analyze these active personal notes and propose clean workspace organization.",
          "HARD RULES:",
          '1. folderMoves: Suggest cleaner folder or hierarchical subfolder paths (e.g. "Work/API", "Personal/Travel") and tag assignments when genuinely better than current, especially moving unfiled notes out of Inbox.',
          "2. mergeProposals: ONLY propose merging unlocked notes (isLocked === false) that are obvious duplicates or fragments of the exact same topic. NEVER include any note where isLocked === true in mergeProposals.",
          "3. linkProposals: Propose complementary note pairs that should cross-link via relatedNoteIds.",
          "4. Preserve 100% of factual details in any mergedContent preview.",
          "",
          `Existing folders: ${folderStr}`,
          `Notes JSON: ${JSON.stringify(digestNotes)}`
        ].join("\n");
        const parsed = await callGenerateJson({
          models: textModelChain,
          systemInstruction: "You are DropKeep Smart Organize. Return structured JSON proposals for user review. Never propose merging locked notes.",
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          responseSchema: {
            type: "OBJECT",
            properties: {
              folderMoves: {
                type: "ARRAY",
                items: {
                  type: "OBJECT",
                  properties: {
                    noteId: { type: "STRING" },
                    suggestedFolder: { type: "STRING" },
                    suggestedTags: { type: "ARRAY", items: { type: "STRING" } },
                    reason: { type: "STRING" }
                  },
                  required: ["noteId", "suggestedFolder", "suggestedTags", "reason"]
                }
              },
              mergeProposals: {
                type: "ARRAY",
                items: {
                  type: "OBJECT",
                  properties: {
                    targetNoteId: { type: "STRING" },
                    sourceNoteIds: { type: "ARRAY", items: { type: "STRING" } },
                    mergedTitle: { type: "STRING" },
                    mergedContent: { type: "STRING" },
                    reason: { type: "STRING" }
                  },
                  required: ["targetNoteId", "sourceNoteIds", "mergedTitle", "mergedContent", "reason"]
                }
              },
              linkProposals: {
                type: "ARRAY",
                items: {
                  type: "OBJECT",
                  properties: {
                    noteIdA: { type: "STRING" },
                    noteIdB: { type: "STRING" },
                    reason: { type: "STRING" }
                  },
                  required: ["noteIdA", "noteIdB", "reason"]
                }
              }
            },
            required: ["folderMoves", "mergeProposals", "linkProposals"]
          },
          apiKey,
          fetchImpl,
          baseDelayMs: 650
        });
        allMoves.push(...parsed.folderMoves || []);
        allMerges.push(...parsed.mergeProposals || []);
        allLinks.push(...parsed.linkProposals || []);
      }
      const safeMerges = allMerges.filter(
        (m) => !lockedIds.has(m.targetNoteId) && Array.isArray(m.sourceNoteIds) && m.sourceNoteIds.length > 0 && m.sourceNoteIds.every((id) => !lockedIds.has(id) && id !== m.targetNoteId)
      );
      return jsonResponse({
        folderMoves: allMoves,
        mergeProposals: safeMerges,
        linkProposals: allLinks.filter((l) => l.noteIdA !== l.noteIdB)
      });
    } catch (err) {
      return errorJsonResponse(err, "Failed to plan smart organization.");
    }
  }
  if (routePath === "embed") {
    try {
      const { text } = body;
      if (typeof text !== "string" || !text.trim()) {
        return jsonResponse({ error: "Text is required for embedding." }, 400);
      }
      const { result: res } = await withModelRetryAndFallback({
        models: [PRIMARY_EMBEDDING_MODEL],
        maxAttemptsPerModel: 4,
        baseDelayMs: 650,
        invoke: (model) => callGeminiRest(
          `${model}:embedContent`,
          {
            content: { parts: [{ text: text.slice(0, 8e3) }] },
            outputDimensionality: 768
          },
          apiKey,
          fetchImpl
        )
      });
      const data = await res.json();
      const values = data.embedding?.values || data.embeddings?.[0]?.values;
      if (!values || values.length === 0) {
        return jsonResponse({ error: "Empty embedding returned from Gemini.", retryable: true }, 502);
      }
      return jsonResponse({ embedding: l2Normalize(values) });
    } catch (err) {
      return errorJsonResponse(err, "Failed to generate embedding.");
    }
  }
  if (routePath === "embed-batch") {
    try {
      const { items } = body;
      if (!Array.isArray(items) || items.length === 0) {
        return jsonResponse({ error: "Array of { id, text } items is required." }, 400);
      }
      const batch = items.slice(0, 25);
      const valid = batch.filter(
        (it) => it && typeof it.id === "string" && typeof it.text === "string" && it.text.trim()
      );
      if (valid.length === 0) {
        return jsonResponse({ embeddings: [] });
      }
      const { result: res } = await withModelRetryAndFallback({
        models: [PRIMARY_EMBEDDING_MODEL],
        maxAttemptsPerModel: 4,
        baseDelayMs: 700,
        invoke: (model) => callGeminiRest(
          `${model}:batchEmbedContents`,
          {
            requests: valid.map((v) => ({
              model: `models/${model}`,
              content: { parts: [{ text: v.text.slice(0, 8e3) }] },
              outputDimensionality: 768
            }))
          },
          apiKey,
          fetchImpl
        )
      });
      const data = await res.json();
      const vectors = (data.embeddings || []).map((emb, idx) => ({
        id: valid[idx].id,
        embedding: emb.values ? l2Normalize(emb.values) : []
      }));
      return jsonResponse({ embeddings: vectors.filter((v) => v.embedding.length > 0) });
    } catch (err) {
      return errorJsonResponse(err, "Batch embedding failed.");
    }
  }
  if (routePath === "extract-attachment") {
    try {
      const { name, mimeType, base64Data, existingFolders } = body;
      const normalizedMime = typeof mimeType === "string" ? normalizeMimeType(mimeType) : "";
      if (!normalizedMime || !ALLOWED_OCR_MIMES.has(normalizedMime)) {
        return jsonResponse({ error: "Unsupported attachment MIME type for text extraction." }, 400);
      }
      const b64Check = sanitizeBase64Payload(base64Data);
      if (!b64Check.ok) {
        return jsonResponse({ error: b64Check.error }, b64Check.status);
      }
      const folderStr = Array.isArray(existingFolders) ? existingFolders.join(", ") : "Inbox";
      const parts = normalizedMime.startsWith("text/") || normalizedMime === "application/json" ? [
        {
          text: [
            `Extract key text, facts, caption, and folder suggestion for file "${String(name || "file")}". Existing folders: [${folderStr}]`,
            decodeBase64Utf8(b64Check.data).slice(0, 24e3)
          ].join("\n\n")
        }
      ] : [
        {
          inline_data: {
            mime_type: normalizedMime,
            data: b64Check.data
          }
        },
        {
          text: `Extract all readable text (OCR), concise caption, up to 3 tags, and best folder from [${folderStr}] for "${String(name || "attachment")}".`
        }
      ];
      const parsed = await callGenerateJson({
        models: textModelChain,
        systemInstruction: "You are DropKeep Attachment Indexer. Transcribe readable text faithfully and return JSON.",
        contents: [{ role: "user", parts }],
        responseSchema: {
          type: "OBJECT",
          properties: {
            extractedText: { type: "STRING" },
            caption: { type: "STRING" },
            suggestedTags: { type: "ARRAY", items: { type: "STRING" } },
            suggestedFolder: { type: "STRING" }
          },
          required: ["extractedText", "caption", "suggestedTags", "suggestedFolder"]
        },
        apiKey,
        fetchImpl
      });
      return jsonResponse(parsed);
    } catch (err) {
      return errorJsonResponse(err, "Attachment extraction failed.");
    }
  }
  if (routePath === "transcribe-audio") {
    try {
      const { name, mimeType, base64Data } = body;
      const normalizedMime = typeof mimeType === "string" ? normalizeMimeType(mimeType) : "";
      if (!normalizedMime || !ALLOWED_AUDIO_MIMES.has(normalizedMime)) {
        return jsonResponse({ error: "Unsupported audio MIME type for transcription." }, 400);
      }
      const b64Check = sanitizeBase64Payload(base64Data);
      if (!b64Check.ok) {
        return jsonResponse({ error: b64Check.error }, b64Check.status);
      }
      const parsed = await callGenerateJson({
        models: ["gemini-3.5-transcribe", ...textModelChain],
        systemInstruction: "You are DropKeep Voice Memo Transcriber. Produce a faithful verbatim transcript, a crisp 1-3 bullet summary in markdown, and up to 3 topic tags.",
        contents: [
          {
            role: "user",
            parts: [
              {
                inline_data: {
                  mime_type: normalizedMime,
                  data: b64Check.data
                }
              },
              {
                text: `Transcribe the voice memo "${String(name || "voice-memo")}" verbatim and summarize key points or action items.`
              }
            ]
          }
        ],
        responseSchema: {
          type: "OBJECT",
          properties: {
            transcript: { type: "STRING" },
            summary: { type: "STRING" },
            suggestedTags: { type: "ARRAY", items: { type: "STRING" } }
          },
          required: ["transcript", "summary", "suggestedTags"]
        },
        apiKey,
        fetchImpl
      });
      return jsonResponse({
        transcript: typeof parsed.transcript === "string" ? parsed.transcript.trim() : "",
        summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
        suggestedTags: Array.isArray(parsed.suggestedTags) ? parsed.suggestedTags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 4) : []
      });
    } catch (err) {
      return errorJsonResponse(err, "Audio transcription failed.");
    }
  }
  const cleanAction = routePath.replace(/^v1beta\/models\//, "").replace(/^models\//, "");
  if (!ALLOWED_PROXY_ENDPOINTS.has(cleanAction)) {
    return jsonResponse({ error: "Endpoint not permitted by DropKeep proxy allowlist." }, 403);
  }
  try {
    const [reqModel, reqAction] = cleanAction.split(":");
    const actionChain = reqAction === "generateContent" ? getTextModelChain(reqModel).map((m) => `${m}:generateContent`) : [cleanAction];
    const { result: upstream } = await withModelRetryAndFallback({
      models: actionChain,
      maxAttemptsPerModel: 3,
      baseDelayMs: 550,
      invoke: (targetAction) => callGeminiRest(targetAction, body, apiKey, fetchImpl)
    });
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { "Content-Type": upstream.headers.get("Content-Type") || "application/json" }
    });
  } catch (err) {
    return errorJsonResponse(err, "Upstream Gemini proxy error.");
  }
}

// src/lib/folders.ts
function normalizeFolderPath(raw) {
  const cleaned = raw.split("/").map((seg) => seg.trim()).filter(Boolean).slice(0, 4).join("/");
  return cleaned || "Inbox";
}

// src/lib/schemaMigration.ts
var VALID_COLORS = /* @__PURE__ */ new Set([
  "default",
  "amber",
  "emerald",
  "sky",
  "violet",
  "rose",
  "slate"
]);
var VALID_RECURRENCE = /* @__PURE__ */ new Set([
  "none",
  "daily",
  "weekdays",
  "weekly",
  "monthly"
]);
var VALID_REASONS = /* @__PURE__ */ new Set([
  "manual",
  "merge",
  "ai-format",
  "ai-clean",
  "smart-organize",
  "restore"
]);
function safePreview(raw) {
  try {
    return JSON.stringify(raw).slice(0, 240);
  } catch {
    return String(raw).slice(0, 240);
  }
}
function sanitizeEncryptedPayload(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const r = raw;
  if (typeof r.iv === "string" && r.iv.length > 0 && typeof r.salt === "string" && r.salt.length > 0 && typeof r.ciphertext === "string" && r.ciphertext.length > 0) {
    return {
      version: 1,
      iv: r.iv,
      salt: r.salt,
      ciphertext: r.ciphertext
    };
  }
  return void 0;
}
function sanitizeAttachment(raw) {
  if (!raw || typeof raw !== "object") return null;
  const r = raw;
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "";
  const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : "";
  if (!id && !name) return null;
  return {
    id: id || `att-repaired-${Math.random().toString(36).slice(2, 8)}`,
    name: name || "attachment",
    mimeType: typeof r.mimeType === "string" && r.mimeType.trim() ? r.mimeType : "application/octet-stream",
    size: typeof r.size === "number" && Number.isFinite(r.size) && r.size >= 0 ? r.size : 0,
    localBlobKey: typeof r.localBlobKey === "string" ? r.localBlobKey : void 0,
    driveFileId: typeof r.driveFileId === "string" ? r.driveFileId : void 0,
    extractedText: typeof r.extractedText === "string" ? r.extractedText : void 0,
    caption: typeof r.caption === "string" ? r.caption : void 0,
    isEncrypted: Boolean(r.isEncrypted),
    createdAt: typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : Date.now()
  };
}
function sanitizeVersion(raw) {
  if (!raw || typeof raw !== "object") return null;
  const r = raw;
  if (typeof r.content !== "string" && typeof r.title !== "string") return null;
  const reason = VALID_REASONS.has(r.reason) ? r.reason : "manual";
  return {
    id: typeof r.id === "string" && r.id.trim() ? r.id.trim() : `ver-repaired-${Math.random().toString(36).slice(2, 8)}`,
    title: typeof r.title === "string" ? r.title : "",
    content: typeof r.content === "string" ? r.content : "",
    timestamp: typeof r.timestamp === "number" && Number.isFinite(r.timestamp) ? r.timestamp : Date.now(),
    reason
  };
}
function validateAndSanitizeNote(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      reason: "Note entry is not an object.",
      rawPreview: safePreview(raw)
    };
  }
  const r = raw;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  if (!id) {
    return {
      ok: false,
      reason: "Note entry is missing a valid string id.",
      rawPreview: safePreview(raw)
    };
  }
  let repaired = false;
  const title = typeof r.title === "string" ? r.title : (repaired = true, "");
  const content = typeof r.content === "string" ? r.content : (repaired = true, "");
  const rawFolder = typeof r.folder === "string" ? r.folder : "Inbox";
  const folder = normalizeFolderPath(rawFolder || "Inbox");
  if (rawFolder !== folder) repaired = true;
  const tags = Array.isArray(r.tags) ? Array.from(
    new Set(
      r.tags.filter((t) => typeof t === "string").map((t) => t.trim().toLowerCase()).filter(Boolean)
    )
  ) : (repaired = true, []);
  const color = VALID_COLORS.has(r.color) ? r.color : "default";
  if (r.color !== color) repaired = true;
  const createdAt = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : now;
  const rawUpdatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : createdAt;
  const updatedAt = Math.max(createdAt, rawUpdatedAt);
  if (typeof r.createdAt !== "number" || typeof r.updatedAt !== "number") repaired = true;
  const attachments = Array.isArray(r.attachments) ? r.attachments.map(sanitizeAttachment).filter((a) => Boolean(a)) : (repaired = true, []);
  const relatedNoteIds = Array.isArray(r.relatedNoteIds) ? Array.from(
    new Set(r.relatedNoteIds.filter((x) => typeof x === "string" && x !== id))
  ) : (repaired = true, []);
  const history = Array.isArray(r.history) ? r.history.map(sanitizeVersion).filter((v) => Boolean(v)).slice(0, 40) : (repaired = true, []);
  const encryptedPayload = sanitizeEncryptedPayload(r.encryptedPayload);
  const isEncrypted = Boolean(r.isEncrypted && encryptedPayload);
  const dueAt = typeof r.dueAt === "number" && Number.isFinite(r.dueAt) ? r.dueAt : null;
  const recurrence = VALID_RECURRENCE.has(
    r.recurrence
  ) ? r.recurrence : void 0;
  const deletedAt = typeof r.deletedAt === "number" && Number.isFinite(r.deletedAt) ? r.deletedAt : null;
  const note = {
    id,
    title,
    content,
    folder,
    tags,
    color,
    isPinned: Boolean(r.isPinned),
    isArchived: Boolean(r.isArchived),
    isLocked: Boolean(r.isLocked || isEncrypted),
    isEncrypted,
    ...encryptedPayload ? { encryptedPayload } : {},
    attachments,
    relatedNoteIds,
    history,
    ...typeof r.historyCount === "number" ? { historyCount: r.historyCount } : {},
    ...Array.isArray(r.embedding) ? { embedding: r.embedding } : {},
    ...typeof r.embeddingTextHash === "string" ? { embeddingTextHash: r.embeddingTextHash } : {},
    ...typeof r.takeoutSourceHash === "string" ? { takeoutSourceHash: r.takeoutSourceHash } : {},
    dueAt,
    ...recurrence ? { recurrence } : {},
    ...typeof r.remindedAt === "number" ? { remindedAt: r.remindedAt } : {},
    createdAt,
    updatedAt,
    deletedAt
  };
  return { ok: true, note, repaired };
}
function validateFolderItem(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "Folder entry is not an object.", rawPreview: safePreview(raw) };
  }
  const r = raw;
  const name = typeof r.name === "string" ? normalizeFolderPath(r.name) : "";
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : name ? `folder-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}` : "";
  if (!id || !name) {
    return {
      ok: false,
      reason: "Folder entry missing valid id or name.",
      rawPreview: safePreview(raw)
    };
  }
  const createdAt = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : now;
  const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? Math.max(createdAt, r.updatedAt) : createdAt;
  const deletedAt = typeof r.deletedAt === "number" && Number.isFinite(r.deletedAt) ? r.deletedAt : null;
  return {
    ok: true,
    folder: {
      id,
      name,
      createdAt,
      updatedAt,
      deletedAt
    }
  };
}
function migrateWorkspacePayload(raw, now = Date.now()) {
  const quarantine = [];
  if (!raw || typeof raw !== "object") {
    return {
      notes: [],
      folders: [],
      purgedNoteIds: {},
      migratedFromVersion: 0,
      quarantine: raw === null || raw === void 0 ? [] : [{ id: `q-${now}`, entity: "note", reason: "Top-level workspace payload is not an object.", rawPreview: safePreview(raw), quarantinedAt: now }]
    };
  }
  const obj = raw;
  const rawVersion = typeof obj.version === "number" && Number.isFinite(obj.version) ? obj.version : 0;
  const rawNotes = Array.isArray(obj.notes) ? obj.notes : [];
  const notes = [];
  for (let i = 0; i < rawNotes.length; i++) {
    const res = validateAndSanitizeNote(rawNotes[i], now);
    if (res.ok) {
      notes.push(res.note);
    } else {
      quarantine.push({
        id: `q-note-${now}-${i}`,
        entity: "note",
        reason: res.reason,
        rawPreview: res.rawPreview,
        quarantinedAt: now
      });
    }
  }
  const rawFolders = Array.isArray(obj.folders) ? obj.folders : [];
  const folders = [];
  for (let i = 0; i < rawFolders.length; i++) {
    const entry = rawFolders[i];
    if (typeof entry === "string" && entry.trim()) {
      const normalized = normalizeFolderPath(entry);
      folders.push({
        id: `folder-${normalized.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        name: normalized,
        createdAt: now,
        updatedAt: now
      });
      continue;
    }
    const res = validateFolderItem(entry, now);
    if (res.ok) {
      folders.push(res.folder);
    } else {
      quarantine.push({
        id: `q-folder-${now}-${i}`,
        entity: "folder",
        reason: res.reason,
        rawPreview: res.rawPreview,
        quarantinedAt: now
      });
    }
  }
  const purgedNoteIds = {};
  if (obj.purgedNoteIds && typeof obj.purgedNoteIds === "object") {
    for (const [k, v] of Object.entries(obj.purgedNoteIds)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        purgedNoteIds[k] = v;
      }
    }
  }
  return {
    notes,
    folders,
    purgedNoteIds,
    migratedFromVersion: rawVersion,
    quarantine
  };
}

// server.ts
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var PORT = Number(process.env.PORT || 3e3);
var SERVER_STARTED_AT = Date.now();
var SESSION_COOKIE_NAME = "dropkeep_session";
var SESSION_TTL_MS = 12 * 60 * 60 * 1e3;
var SESSION_SECRET = process.env.DROPKEEP_SESSION_SECRET?.trim() || crypto.randomBytes(32).toString("hex");
var rateBuckets = /* @__PURE__ */ new Map();
var RATE_WINDOW_MS = 6e4;
var RATE_MAX_REQUESTS = 90;
var MAX_RATE_BUCKETS = 2e3;
function pruneRateBuckets(now = Date.now()) {
  for (const [k, timestamps] of rateBuckets.entries()) {
    const active = timestamps.filter((ts) => now - ts < RATE_WINDOW_MS);
    if (active.length === 0) {
      rateBuckets.delete(k);
    } else {
      rateBuckets.set(k, active);
    }
  }
  while (rateBuckets.size > MAX_RATE_BUCKETS) {
    const oldestKey = rateBuckets.keys().next().value;
    if (!oldestKey) break;
    rateBuckets.delete(oldestKey);
  }
}
setInterval(() => pruneRateBuckets(), 12e4).unref();
function rateLimitMiddleware(req, res, next) {
  const key = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  if (rateBuckets.size > MAX_RATE_BUCKETS - 50) {
    pruneRateBuckets(now);
  }
  const prev = rateBuckets.get(key) || [];
  const active = prev.filter((ts) => now - ts < RATE_WINDOW_MS);
  if (active.length >= RATE_MAX_REQUESTS) {
    res.status(429).json({ error: "Rate limit exceeded. Please retry shortly." });
    return;
  }
  active.push(now);
  rateBuckets.delete(key);
  rateBuckets.set(key, active);
  next();
}
function timingSafeMatch(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}
function signSessionToken(expiresAt) {
  const payload = String(expiresAt);
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(payload).digest("hex");
  return `${payload}.${sig}`;
}
function verifySessionToken(token) {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const expectedSig = crypto.createHmac("sha256", SESSION_SECRET).update(expStr).digest("hex");
  return timingSafeMatch(sig, expectedSig);
}
function isOriginOrCustomHeaderValid(req) {
  if (req.header("x-requested-with")) return true;
  const origin = req.header("origin");
  const host = req.header("x-forwarded-host") || req.header("host");
  if (!origin || !host) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
function verifyPinMiddleware(req, res, next) {
  const expectedPin = process.env.DROPKEEP_ACCESS_PIN?.trim();
  if (!expectedPin) {
    next();
    return;
  }
  const cookies = parseCookies(req.header("cookie"));
  if (verifySessionToken(cookies[SESSION_COOKIE_NAME])) {
    if (req.method !== "GET" && req.method !== "HEAD" && !isOriginOrCustomHeaderValid(req)) {
      res.status(403).json({ error: "Cross-origin session mutation blocked." });
      return;
    }
    next();
    return;
  }
  const headerPin = req.header("x-dropkeep-pin") || "";
  const authHeader = req.header("authorization") || "";
  const bearerPin = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const provided = headerPin || bearerPin;
  if (!provided || !timingSafeMatch(provided, expectedPin)) {
    res.status(401).json({ error: "Invalid or missing DropKeep access PIN." });
    return;
  }
  next();
}
function setSessionCookie(res, value, maxAgeSec) {
  const encoded = encodeURIComponent(value);
  res.setHeader(
    "Set-Cookie",
    `${SESSION_COOKIE_NAME}=${encoded}; Path=/; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=None; Partitioned`
  );
}
function bridgeCsrfMiddleware(req, res, next) {
  if (req.method !== "GET" && req.method !== "HEAD" && !isOriginOrCustomHeaderValid(req)) {
    res.status(403).json({ error: "Cross-origin bridge mutation blocked." });
    return;
  }
  next();
}
var BRIDGE_DIR = process.env.DROPKEEP_DATA_DIR?.trim() ? path.resolve(process.env.DROPKEEP_DATA_DIR.trim()) : path.resolve(__dirname, ".dropkeep");
var BRIDGE_FILE = path.resolve(BRIDGE_DIR, "workspace.json");
var sseClients = /* @__PURE__ */ new Set();
var selfWriteIgnoreUntil = 0;
function broadcastBridgeEvent(event, data) {
  const payload = `event: ${event}
data: ${JSON.stringify(data)}

`;
  for (const client of sseClients) {
    try {
      client.write(payload);
    } catch {
      sseClients.delete(client);
    }
  }
}
function startBridgeFileWatcher() {
  try {
    if (!fs.existsSync(BRIDGE_DIR)) {
      fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    }
    let debounceTimer = null;
    fs.watch(BRIDGE_DIR, (_eventType, filename) => {
      if (filename && filename !== "workspace.json") return;
      if (Date.now() < selfWriteIgnoreUntil) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        if (Date.now() < selfWriteIgnoreUntil) return;
        try {
          if (!fs.existsSync(BRIDGE_FILE)) return;
          const parsed = JSON.parse(fs.readFileSync(BRIDGE_FILE, "utf8"));
          broadcastBridgeEvent("workspace-updated", {
            exportedAt: parsed.exportedAt || (/* @__PURE__ */ new Date()).toISOString(),
            count: Array.isArray(parsed.notes) ? parsed.notes.length : 0,
            source: "cli-watch"
          });
        } catch {
        }
      }, 220);
    });
  } catch (err) {
    console.warn("Bridge watcher disabled:", err instanceof Error ? err.message : err);
  }
}
async function startServer() {
  const app = express();
  app.use(express.json({ limit: "12mb" }));
  app.get("/api/health", (req, res) => {
    const cookies = parseCookies(req.header("cookie"));
    const pinRequired = Boolean(process.env.DROPKEEP_ACCESS_PIN?.trim());
    res.json({
      ok: true,
      pinRequired,
      sessionValid: !pinRequired || verifySessionToken(cookies[SESSION_COOKIE_NAME]),
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      uptimeSec: Math.floor((Date.now() - SERVER_STARTED_AT) / 1e3),
      desktopDataDir: Boolean(process.env.DROPKEEP_DATA_DIR?.trim())
    });
  });
  app.get("/api/desktop/diagnostics", verifyPinMiddleware, (_req, res) => {
    let bridgeExists = false;
    let noteCount = 0;
    try {
      bridgeExists = fs.existsSync(BRIDGE_FILE);
      if (bridgeExists) {
        const raw = JSON.parse(fs.readFileSync(BRIDGE_FILE, "utf8"));
        noteCount = Array.isArray(raw.notes) ? raw.notes.length : 0;
      }
    } catch {
      bridgeExists = false;
    }
    res.json({
      ok: true,
      schemaVersion: 2,
      bridgeExists,
      noteCount,
      sseClients: sseClients.size,
      rateLimiterBuckets: rateBuckets.size,
      uptimeSec: Math.floor((Date.now() - SERVER_STARTED_AT) / 1e3)
    });
  });
  app.post("/api/auth/session", rateLimitMiddleware, (req, res) => {
    const expectedPin = process.env.DROPKEEP_ACCESS_PIN?.trim();
    if (!expectedPin) {
      res.json({ ok: true, pinRequired: false });
      return;
    }
    const provided = String(req.body?.pin || "");
    if (!provided || !timingSafeMatch(provided, expectedPin)) {
      res.status(401).json({ error: "Invalid DropKeep access PIN." });
      return;
    }
    const expiresAt = Date.now() + SESSION_TTL_MS;
    setSessionCookie(res, signSessionToken(expiresAt), Math.floor(SESSION_TTL_MS / 1e3));
    res.json({ ok: true, pinRequired: true, expiresAt });
  });
  app.delete("/api/auth/session", (_req, res) => {
    setSessionCookie(res, "", 0);
    res.json({ ok: true });
  });
  app.all("/api/gemini/*", rateLimitMiddleware, verifyPinMiddleware, async (req, res) => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const url = `http://localhost:${PORT}${req.originalUrl}`;
      const webReq = new Request(url, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? void 0 : JSON.stringify(req.body ?? {})
      });
      const webRes = await handleGeminiRequest(webReq, {
        apiKey: process.env.GEMINI_API_KEY,
        accessPin: process.env.DROPKEEP_ACCESS_PIN,
        preferredTextModel: process.env.GEMINI_TEXT_MODEL,
        skipPinCheck: true
      });
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const text = await webRes.text();
      res.status(webRes.status).send(text);
    } catch (err) {
      console.error("Gemini gateway error:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
    }
  });
  app.get("/api/bridge/workspace", verifyPinMiddleware, (_req, res) => {
    try {
      if (!fs.existsSync(BRIDGE_FILE)) {
        res.json({ ok: true, exists: false, workspace: null });
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(BRIDGE_FILE, "utf8"));
      res.json({ ok: true, exists: true, workspace: parsed });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Bridge read failed." });
    }
  });
  app.post("/api/bridge/workspace", bridgeCsrfMiddleware, verifyPinMiddleware, (req, res) => {
    try {
      const body = req.body;
      if (!body || !Array.isArray(body.notes) || !Array.isArray(body.folders)) {
        res.status(400).json({ error: "Invalid workspace payload." });
        return;
      }
      if (body.notes.length > 2e4 || body.folders.length > 2e3) {
        res.status(413).json({ error: "Workspace exceeds bridge item count limit." });
        return;
      }
      const migrated = migrateWorkspacePayload(body);
      if (!fs.existsSync(BRIDGE_DIR)) {
        fs.mkdirSync(BRIDGE_DIR, { recursive: true });
      }
      const payload = {
        app: "DropKeep",
        version: 2,
        exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
        folders: migrated.folders,
        notes: migrated.notes,
        purgedNoteIds: migrated.purgedNoteIds
      };
      selfWriteIgnoreUntil = Date.now() + 800;
      fs.writeFileSync(BRIDGE_FILE, JSON.stringify(payload, null, 2), "utf8");
      broadcastBridgeEvent("workspace-updated", {
        exportedAt: payload.exportedAt,
        count: payload.notes.length,
        source: "browser-push"
      });
      res.json({
        ok: true,
        exportedAt: payload.exportedAt,
        notes: payload.notes.length,
        quarantined: migrated.quarantine.length
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Bridge write failed." });
    }
  });
  app.get("/api/bridge/events", verifyPinMiddleware, (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    sseClients.add(res);
    req.on("close", () => {
      sseClients.delete(res);
    });
  });
  startBridgeFileWatcher();
  const httpServer = http.createServer(app);
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const hmrDisabled = process.env.DISABLE_HMR === "true";
    const vite = await createViteServer({
      plugins: hmrDisabled ? [
        {
          name: "dropkeep-disable-hmr-ws",
          enforce: "post",
          transform(code, id) {
            if (id.replace(/\\/g, "/").endsWith("/vite/dist/client/client.mjs")) {
              return code.replace(
                "transport.connect(createHMRHandler(handleMessage));",
                "/* HMR WebSocket disabled via DISABLE_HMR */"
              ).replace(
                "setupForwardConsoleHandler(transport, forwardConsole);",
                "/* Console forwarding disabled via DISABLE_HMR */"
              ).replace(
                'else throw new SendBeforeConnectError("send was called before connect");',
                "else return;"
              ).replace(
                'else throw new SendBeforeConnectError("invoke was called before connect");',
                "else return;"
              );
            }
            return null;
          }
        }
      ] : [],
      server: {
        middlewareMode: true,
        hmr: hmrDisabled ? false : { server: httpServer },
        ws: hmrDisabled ? false : { server: httpServer },
        watch: hmrDisabled ? null : void 0
      },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const localDist = path.resolve(__dirname, "dist");
    const parentDist = path.resolve(__dirname, "..", "dist");
    const distDir = fs.existsSync(localDist) ? localDist : parentDist;
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      const indexFile = path.join(distDir, "index.html");
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send("Build output not found.");
      }
    });
  }
  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`DropKeep server running on http://localhost:${PORT}`);
  });
}
if (process.env.DROPKEEP_NO_LISTEN !== "1") {
  startServer().catch((err) => {
    console.error("Failed to start DropKeep server:", err);
    process.exit(1);
  });
}
export {
  pruneRateBuckets
};
