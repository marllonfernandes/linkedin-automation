import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { runCurationJob } from "../src/job/main.js";
import { DraftStatus, normalizeUrl, urlHash } from "../src/models.js";

function makeArticle(title, url, source = "Tech Blog") {
  const normalizedUrl = normalizeUrl(url);
  return { title, url, normalizedUrl, urlId: urlHash(normalizedUrl), summary: "Resumo", source };
}

class InMemoryRepo {
  constructor(claimed = []) {
    this.claimed = new Set(claimed);
    this.drafts = new Map();
  }

  async tryClaimArticle(article) {
    if (this.claimed.has(article.urlId)) return false;
    this.claimed.add(article.urlId);
    return true;
  }

  async releaseArticleClaim(article) {
    this.claimed.delete(article.urlId);
  }

  async saveDraft(draft) {
    this.drafts.set(draft.draft_id, draft);
  }

  async updateTelegramMessageId(draftId, messageId) {
    this.drafts.get(draftId).telegram_message_id = messageId;
  }

  async updateStatus(draftId, status, extra = {}) {
    Object.assign(this.drafts.get(draftId), extra, { status });
  }

  async listSavedDrafts(limit = 10) {
    const items = [...this.drafts.values()]
      .filter((d) => d.status === DraftStatus.SAVED)
      .sort((a, b) => (Date.parse(a.saved_at || a.created_at || "") || 0) - (Date.parse(b.saved_at || b.created_at || "") || 0));
    return items.slice(0, limit);
  }

  async requeueSavedDraft(draftId, { runId, callbackUrl, approvalToken }) {
    Object.assign(this.drafts.get(draftId), {
      status: DraftStatus.PENDING,
      run_id: runId,
      callback_url: callbackUrl,
      approval_token: approvalToken,
      requeued_at: new Date().toISOString(),
    });
  }
}

test("runCurationJob gera até MAX_DRAFTS_PER_RUN e ignora duplicados", async () => {
  const a1 = makeArticle("Artigo 1", "https://example.com/1");
  const a2 = makeArticle("Artigo 2", "https://example.com/2");
  const a3 = makeArticle("Artigo 3", "https://example.com/3");

  const repo = new InMemoryRepo([a1.urlId]);
  const sent = [];
  const callbacks = [];

  const config = loadConfig({
    MAX_DRAFTS_PER_RUN: "2",
    RUN_ID: "exec-1",
    CALLBACK_URL: "https://workflowexecutions.googleapis.com/callback/1",
  });

  const drafts = await runCurationJob({
    config,
    rssReader: { fetchArticles: async () => [a1, a2, a3] },
    repo,
    generator: {
      generateDraft: async (article) => ({
        hook: `Análise: ${article.title}`,
        body: "Trade-offs práticos.",
        hashtags: ["Cloud", "IA"],
      }),
    },
    telegramClient: {
      sendDraftForApproval: async (draft) => {
        sent.push(draft);
        return 100 + sent.length;
      },
    },
    workflowsClient: {
      sendCallback: async (url, payload) => callbacks.push({ url, payload }),
    },
  });

  assert.equal(drafts.length, 2);
  assert.deepEqual(
    drafts.map((d) => d.article_title),
    ["Artigo 2", "Artigo 3"],
  );
  assert.ok(drafts.every((d) => d.status === DraftStatus.PENDING));
  assert.equal(sent.length, 2);
  assert.equal(callbacks.length, 0);
});

test("runCurationJob envia callback no_content e avisa no Telegram quando não há artigos novos", async () => {
  const a1 = makeArticle("Artigo 1", "https://example.com/1");
  const repo = new InMemoryRepo([a1.urlId]);
  const callbacks = [];
  const messages = [];

  const config = loadConfig({
    MAX_DRAFTS_PER_RUN: "2",
    RUN_ID: "exec-2",
    CALLBACK_URL: "https://workflowexecutions.googleapis.com/callback/2",
  });

  const drafts = await runCurationJob({
    config,
    rssReader: { fetchArticles: async () => [a1] },
    repo,
    generator: { generateDraft: async () => { throw new Error("não deve chamar"); } },
    telegramClient: {
      sendDraftForApproval: async () => 1,
      sendMessage: async (text) => {
        messages.push(text);
        return 2;
      },
    },
    workflowsClient: {
      sendCallback: async (url, payload) => callbacks.push({ url, payload }),
    },
  });

  assert.equal(drafts.length, 0);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /exec-2/);
  assert.match(messages[0], /nenhum artigo novo/);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].payload.decision, "no_content");
});

test("runCurationJob envia callback no_content mesmo se o aviso no Telegram falhar", async () => {
  const repo = new InMemoryRepo([]);
  const callbacks = [];

  const config = loadConfig({
    MAX_DRAFTS_PER_RUN: "2",
    RUN_ID: "exec-3",
    CALLBACK_URL: "https://workflowexecutions.googleapis.com/callback/3",
  });

  const drafts = await runCurationJob({
    config,
    rssReader: { fetchArticles: async () => [] },
    repo,
    generator: { generateDraft: async () => { throw new Error("não deve chamar"); } },
    telegramClient: {
      sendDraftForApproval: async () => 1,
      sendMessage: async () => {
        throw new Error("Telegram indisponível");
      },
    },
    workflowsClient: {
      sendCallback: async (url, payload) => callbacks.push({ url, payload }),
    },
  });

  assert.equal(drafts.length, 0);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0].payload.decision, "no_content");
});

test("runCurationJob reaproveita 1 rascunho salvo, expira antigo e completa com RSS", async () => {
  const repo = new InMemoryRepo([]);
  const now = Date.now();
  await repo.saveDraft({
    draft_id: "saved-expired",
    run_id: "exec-0",
    article_title: "Artigo Expirado",
    article_url: "https://example.com/expired",
    article_source: "Blog",
    content: "Conteúdo expirado",
    status: DraftStatus.SAVED,
    saved_at: new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString(),
  });
  await repo.saveDraft({
    draft_id: "saved-valid",
    run_id: "exec-0",
    article_title: "Artigo Salvo Válido",
    article_url: "https://example.com/saved",
    article_source: "Blog",
    content: "Conteúdo salvo",
    status: DraftStatus.SAVED,
    saved_at: new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString(),
  });

  const a1 = makeArticle("Artigo Novo", "https://example.com/novo");
  const sent = [];
  let geminiCalls = 0;

  const config = loadConfig({
    MAX_DRAFTS_PER_RUN: "2",
    MAX_SAVED_DRAFTS_PER_RUN: "1",
    SAVED_DRAFT_TTL_DAYS: "14",
    RUN_ID: "exec-4",
    CALLBACK_URL: "https://workflowexecutions.googleapis.com/callback/4",
  });

  const drafts = await runCurationJob({
    config,
    rssReader: { fetchArticles: async () => [a1] },
    repo,
    generator: {
      generateDraft: async (article) => {
        geminiCalls += 1;
        return { hook: article.title, body: "Novo post", hashtags: ["Cloud"] };
      },
    },
    telegramClient: {
      sendDraftForApproval: async (draft) => {
        sent.push(draft);
        return 200 + sent.length;
      },
    },
    workflowsClient: { sendCallback: async () => {} },
  });

  assert.equal(drafts.length, 2);
  assert.equal(drafts[0].draft_id, "saved-valid");
  assert.equal(drafts[0].run_id, "exec-4");
  assert.equal(drafts[0].callback_url, "https://workflowexecutions.googleapis.com/callback/4");
  assert.equal(drafts[1].article_title, "Artigo Novo");
  assert.equal(geminiCalls, 1);
  assert.equal(repo.drafts.get("saved-expired").status, DraftStatus.EXPIRED);
  assert.equal(sent.length, 2);
});
