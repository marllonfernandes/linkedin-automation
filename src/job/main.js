import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

import { loadConfig } from "../config.js";
import { createDraftRecord, DraftStatus, renderPost } from "../models.js";
import { FirestoreRepository } from "../clients/firestoreRepo.js";
import { GCSStorageClient } from "../clients/gcsClient.js";
import { GeminiDraftGenerator } from "../clients/geminiClient.js";
import { RSSReader } from "../clients/rssReader.js";
import { TelegramClient } from "../clients/telegramClient.js";
import { WorkflowsCallbackClient } from "../clients/workflowsClient.js";

export async function runCurationJob({
  config,
  rssReader,
  repo,
  generator,
  storageClient = null,
  telegramClient = null,
  workflowsClient = null,
}) {
  const runId = config.runId || `run-${crypto.randomBytes(6).toString("hex")}`;
  console.log(
    `[Job] Iniciando curadoria (runId=${runId}, maxDrafts=${config.maxDraftsPerRun})`,
  );

  const createdDrafts = [];

  const maxSaved = config.maxSavedDraftsPerRun ?? 1;
  if (maxSaved > 0 && typeof repo.listSavedDrafts === "function") {
    const savedDrafts = await repo.listSavedDrafts(10);
    const ttlMs = (config.savedDraftTtlDays || 14) * 24 * 60 * 60 * 1000;

    for (const savedDraft of savedDrafts) {
      if (createdDrafts.length >= maxSaved || createdDrafts.length >= config.maxDraftsPerRun) {
        break;
      }

      const savedTs = Date.parse(savedDraft.saved_at || savedDraft.created_at || "");
      if (!Number.isNaN(savedTs) && Date.now() - savedTs > ttlMs) {
        if (typeof repo.updateStatus === "function") {
          await repo.updateStatus(savedDraft.draft_id, DraftStatus.EXPIRED);
          console.log(`[Job] Rascunho salvo ${savedDraft.draft_id} expirado por TTL.`);
        }
        continue;
      }

      const approvalToken = crypto.randomBytes(24).toString("base64url");
      await repo.requeueSavedDraft(savedDraft.draft_id, {
        runId,
        callbackUrl: config.callbackUrl,
        approvalToken,
      });

      const requeuedDraft = {
        ...savedDraft,
        status: DraftStatus.PENDING,
        run_id: runId,
        callback_url: config.callbackUrl,
        approval_token: approvalToken,
        requeued_at: new Date().toISOString(),
      };

      if (!config.dryRun && telegramClient) {
        let imageAsset = null;
        if (
          requeuedDraft.diagram_gcs_object &&
          storageClient?.isConfigured &&
          typeof storageClient.downloadObject === "function"
        ) {
          try {
            const downloaded = await storageClient.downloadObject(requeuedDraft.diagram_gcs_object);
            if (downloaded?.buffer) {
              imageAsset = {
                buffer: downloaded.buffer,
                mimeType: downloaded.contentType || requeuedDraft.diagram_mime_type || "image/png",
              };
            }
          } catch (err) {
            console.warn(
              `[Job] Falha ao baixar infográfico salvo (${requeuedDraft.diagram_gcs_object}): ${err.message}`,
            );
          }
        }

        const messageId = await telegramClient.sendDraftForApproval(
          requeuedDraft,
          config.approvalServiceUrl,
          imageAsset,
        );
        requeuedDraft.telegram_message_id = messageId;
        await repo.updateTelegramMessageId(requeuedDraft.draft_id, messageId);
        console.log(`[Job] Rascunho salvo ${requeuedDraft.draft_id} reenviado ao Telegram (msg=${messageId})`);
      } else {
        console.log(`[Job] DRY_RUN ativo: rascunho salvo ${requeuedDraft.draft_id} reativado.`);
      }

      createdDrafts.push(requeuedDraft);
    }
  }

  const articles = await rssReader.fetchArticles(config.rssFeeds, config.maxItemsPerFeed);
  console.log(`[Job] Artigos coletados dos feeds RSS: ${articles.length}`);

  for (const article of articles) {
    if (createdDrafts.length >= config.maxDraftsPerRun) {
      break;
    }

    const claimed = await repo.tryClaimArticle(article, runId);
    if (!claimed) {
      console.log(`[Job] Artigo já processado, ignorando: ${article.normalizedUrl}`);
      continue;
    }

    let generated;
    try {
      generated = await generator.generateDraft(article);
    } catch (err) {
      console.error(`[Job] Erro no Gemini para ${article.normalizedUrl}:`, err);
      await repo.releaseArticleClaim(article);
      continue;
    }

    const draftId = crypto.randomBytes(6).toString("hex");
    let imageAsset = null;
    let diagramGcsObject = "";
    let diagramMimeType = "image/png";

    if (generated.needs_diagram && generated.infographic_brief && generator.generateInfographic) {
      try {
        imageAsset = await generator.generateInfographic(generated.infographic_brief);
        if (imageAsset?.buffer && storageClient?.isConfigured) {
          diagramMimeType = imageAsset.mimeType || "image/png";
          const ext = diagramMimeType.includes("jpeg") ? "jpg" : "png";
          const objectName = `drafts/${draftId}.${ext}`;
          await storageClient.uploadObject(objectName, imageAsset.buffer, diagramMimeType);
          diagramGcsObject = objectName;
          console.log(`[Job] Infográfico salvo no GCS: gs://${storageClient.bucket}/${objectName}`);
        }
      } catch (err) {
        console.warn(`[Job] Falha ao gerar/salvar infográfico para ${draftId}, seguindo só com texto: ${err.message}`);
        imageAsset = null;
      }
    }

    const draft = createDraftRecord({
      draftId,
      runId,
      articleTitle: article.title,
      articleUrl: article.normalizedUrl,
      articleSource: article.source,
      content: renderPost(generated, article.normalizedUrl),
      infographicBrief: generated.infographic_brief || "",
      diagramGcsObject,
      diagramMimeType,
      status: DraftStatus.PENDING,
      callbackUrl: config.callbackUrl,
      approvalToken: crypto.randomBytes(24).toString("base64url"),
    });

    await repo.saveDraft(draft);

    if (!config.dryRun && telegramClient) {
      const messageId = await telegramClient.sendDraftForApproval(
        draft,
        config.approvalServiceUrl,
        imageAsset,
      );
      draft.telegram_message_id = messageId;
      await repo.updateTelegramMessageId(draft.draft_id, messageId);
      console.log(`[Job] Rascunho ${draft.draft_id} enviado ao Telegram (msg=${messageId})`);
    } else {
      console.log(`[Job] DRY_RUN ativo: rascunho ${draft.draft_id} salvo no Firestore.`);
    }

    createdDrafts.push(draft);
  }

  if (createdDrafts.length === 0) {
    console.log("[Job] Nenhum artigo novo encontrado nesta execução.");
    if (!config.dryRun && telegramClient?.sendMessage) {
      try {
        await telegramClient.sendMessage(
          `ℹ️ Curadoria executada (run ${runId}): nenhum artigo novo encontrado nos ${config.rssFeeds.length} feed(s) RSS (${articles.length} artigo(s) coletado(s)).`,
        );
        console.log("[Job] Aviso de 'no_content' enviado ao Telegram.");
      } catch (err) {
        console.warn(`[Job] Falha ao enviar aviso de 'no_content' ao Telegram: ${err.message}`);
      }
    }
    if (config.callbackUrl && !config.dryRun && workflowsClient) {
      await workflowsClient.sendCallback(config.callbackUrl, {
        decision: "no_content",
        run_id: runId,
      });
      console.log("[Job] Callback 'no_content' enviado ao Cloud Workflows.");
    }
  }

  console.log(`[Job] Curadoria finalizada com ${createdDrafts.length} rascunho(s).`);
  return createdDrafts;
}

export async function main() {
  const config = loadConfig();
  const rssReader = new RSSReader();
  const repo = new FirestoreRepository({
    projectId: config.gcpProjectId,
    database: config.firestoreDatabase,
  });
  const generator = new GeminiDraftGenerator({
    apiKey: config.geminiApiKey,
    model: config.geminiModel,
    imageModel: config.geminiImageModel,
  });
  const storageClient = config.gcsBucket
    ? new GCSStorageClient({ bucket: config.gcsBucket })
    : null;
  const telegramClient = config.dryRun
    ? null
    : new TelegramClient({
        botToken: config.telegramBotToken,
        chatId: config.telegramChatId,
      });
  const workflowsClient = new WorkflowsCallbackClient();

  await runCurationJob({
    config,
    rssReader,
    repo,
    generator,
    storageClient,
    telegramClient,
    workflowsClient,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async (err) => {
    console.error("[Job] Falha fatal:", err);
    try {
      const cfg = loadConfig();
      if (!cfg.dryRun && cfg.telegramBotToken && cfg.telegramChatId) {
        const tg = new TelegramClient({
          botToken: cfg.telegramBotToken,
          chatId: cfg.telegramChatId,
          timeoutMs: 5000,
        });
        await tg.sendMessage(`🚨 Falha fatal no Cloud Run Job de curadoria: ${String(err?.message || err).slice(0, 200)}`);
      }
    } catch (notifyErr) {
      console.warn("[Job] Falha ao notificar erro fatal no Telegram:", notifyErr.message);
    }
    process.exit(1);
  });
}
