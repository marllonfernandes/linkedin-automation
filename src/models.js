import crypto from "node:crypto";
import zlib from "node:zlib";

export const DraftStatus = Object.freeze({
  PENDING: "pending",
  APPROVED: "approved",
  PUBLISHING: "publishing",
  PUBLISHED: "published",
  REJECTED: "rejected",
  SAVED: "saved",
  EXPIRED: "expired",
});

/**
 * Valida URL externa contra SSRF (bloqueia loopback, link-local, metadata cloud e IPs privados RFC1918).
 */
export function isSafeExternalHttpUrl(rawUrl, { allowHttp = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return false;
  }

  const allowedProtocols = allowHttp ? ["http:", "https:"] : ["https:"];
  if (!allowedProtocols.includes(parsed.protocol)) {
    return false;
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host === "metadata.google.internal" ||
    host.endsWith(".internal") ||
    host.endsWith(".local")
  ) {
    return false;
  }

  // Bloqueia endereços IPv4 privados, loopback e link-local
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return false;
    }
  }

  // Bloqueia prefixos IPv6 loopback/link-local/unique-local
  if (host.includes(":") && (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd"))) {
    return false;
  }

  return true;
}

/**
 * Normaliza URL removendo fragmentos e barras finais para dedupe consistente.
 */
export function normalizeUrl(rawUrl) {
  const parsed = new URL(String(rawUrl).trim());
  parsed.hash = "";
  parsed.protocol = parsed.protocol.toLowerCase();
  parsed.hostname = parsed.hostname.toLowerCase();
  const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
  parsed.pathname = cleanPath;
  return parsed.toString();
}

/**
 * Hash SHA-256 determinístico usado como ID de documento no Firestore.
 */
export function urlHash(rawUrl) {
  return crypto.createHash("sha256").update(normalizeUrl(rawUrl)).digest("hex");
}

/**
 * Constrói um diagrama Mermaid 100% válido a partir de uma lista de etapas/componentes.
 */
export function buildMermaidFromSteps(steps = []) {
  const cleanSteps = (Array.isArray(steps) ? steps : [])
    .map((step) => String(step || "").replace(/["\r\n]/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 6);

  if (cleanSteps.length < 2) {
    return "";
  }

  const lines = ["flowchart TD"];
  cleanSteps.forEach((label, idx) => {
    lines.push(`  N${idx}["${label}"]`);
  });
  for (let i = 0; i < cleanSteps.length - 1; i += 1) {
    lines.push(`  N${i} --> N${i + 1}`);
  }
  return lines.join("\n");
}

/**
 * Limpa cercas markdown (```mermaid ... ```) e gera URL PNG via Kroki (deflate + base64url).
 */
export function buildMermaidImageUrl(mermaidCode = "") {
  const clean = String(mermaidCode || "")
    .replace(/^```(?:mermaid)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  if (!clean) {
    return "";
  }

  const compressed = zlib.deflateSync(Buffer.from(clean, "utf-8"), { level: 9 });
  const encoded = compressed.toString("base64url");
  return `https://kroki.io/mermaid/png/${encoded}`;
}

/**
 * Formata o rascunho estruturado gerado pelo Gemini para publicação escaneável no LinkedIn.
 */
export function renderPost(generatedDraft, sourceUrl) {
  const hook = String(generatedDraft.hook || "").trim();
  const context = String(generatedDraft.context || generatedDraft.body || "").trim();

  const keyPoints = Array.isArray(generatedDraft.key_points)
    ? generatedDraft.key_points
        .map((point) => String(point).trim().replace(/^[-•▸*]\s*/, ""))
        .filter(Boolean)
        .map((point) => `▸ ${point}`)
        .join("\n")
    : "";

  const practicalExample = String(generatedDraft.practical_example || "").trim();
  const exampleBlock = practicalExample ? `Na prática:\n${practicalExample}` : "";

  const closingQuestion = String(generatedDraft.closing_question || "").trim();

  const hashtags = Array.isArray(generatedDraft.hashtags)
    ? generatedDraft.hashtags
        .map((tag) => String(tag).trim())
        .filter(Boolean)
        .map((tag) => (tag.startsWith("#") ? tag : `#${tag}`))
        .join(" ")
    : "";

  return [
    hook,
    context,
    keyPoints,
    exampleBlock,
    closingQuestion,
    `Fonte: ${sourceUrl}`,
    hashtags,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function createDraftRecord({
  draftId,
  runId,
  articleTitle,
  articleUrl,
  articleSource = "",
  content,
  infographicBrief = "",
  diagramGcsObject = "",
  diagramMimeType = "image/png",
  callbackUrl = "",
  approvalToken = "",
  status = DraftStatus.PENDING,
}) {
  const now = new Date().toISOString();
  return {
    draft_id: draftId,
    run_id: runId,
    article_title: articleTitle,
    article_url: articleUrl,
    article_source: articleSource,
    content,
    infographic_brief: infographicBrief,
    diagram_gcs_object: diagramGcsObject,
    diagram_mime_type: diagramMimeType,
    include_diagram: Boolean(diagramGcsObject),
    status,
    callback_url: callbackUrl,
    approval_token: approvalToken,
    telegram_message_id: null,
    linkedin_post_urn: null,
    created_at: now,
    updated_at: now,
  };
}
