# CONTEXT.md — LinkedIn Automation GCP

## Visão Geral
Automação serverless no GCP para curadoria de artigos técnicos via RSS, geração de rascunhos (texto + infográfico opcional) com Gemini, aprovação *Human-in-the-Loop* via Telegram e publicação no LinkedIn orquestrada por Cloud Workflows.

## Stack
- **Runtime:** Node.js `>=22.0.0` (ESM, `"type": "module"`)
- **HTTP Service:** Express `^4.21.2` ([src/service/app.js](src/service/app.js), [src/service/server.js](src/service/server.js))
- **Banco de Dados:** Google Cloud Firestore (`@google-cloud/firestore`) — coleções `drafts`, `processed_urls`, `oauth_states` ([src/clients/firestoreRepo.js](src/clients/firestoreRepo.js))
- **Storage:** Google Cloud Storage (`GCS_BUCKET`) para infográficos em `drafts/<draftId>.(png|jpg)`
- **Orquestração:** Cloud Workflows ([workflows/linkedin_publish_workflow.yaml](workflows/linkedin_publish_workflow.yaml)) + Cloud Scheduler
- **Integrações:** Gemini (`@google/genai`), Telegram Bot API, LinkedIn API, Secret Manager, RSS (`rss-parser`)

## Módulos Principais
- `src/job/main.js` — Cloud Run Job de curadoria (`runCurationJob`): reativa até `MAX_SAVED_DRAFTS_PER_RUN` rascunho(s) da fila `saved` (FIFO, TTL `SAVED_DRAFT_TTL_DAYS`), coleta feeds RSS e gera novos rascunhos até `MAX_DRAFTS_PER_RUN`.
- `src/job/tokenCheck.js` — Cloud Run Job semanal que verifica expiração do token OAuth do LinkedIn e envia link de renovação no Telegram.
- `src/service/app.js` — Cloud Run Service (`linkedin-approval-service`):
  - `GET /health`
  - `POST /webhook/telegram` — recebe `callback_query` (`approve`, `approve_media`, `approve_text`, `save`, `reject`) validando `x-telegram-bot-api-secret-token` e `TELEGRAM_CHAT_ID`.
  - `GET/POST /approve/:draftId` — aprovação/rejeição via link com `approval_token` individual e TTL de 48h.
  - `POST /internal/publish` — endpoint OIDC chamado pelo Cloud Workflows para publicar no LinkedIn via `publishDraftById`.
  - `GET /auth/linkedin/start` e `GET /auth/linkedin/callback` — fluxo OAuth 2.0 para renovação de token no Secret Manager.
- `src/models.js` — `DraftStatus` (`pending`, `approved`, `publishing`, `published`, `rejected`, `saved`, `expired`), validação SSRF (`isSafeExternalHttpUrl`) e formatação do post (`renderPost`).
- `src/config.js` — carregamento de variáveis de ambiente (`loadConfig`).

## Scripts e Deploy
- `npm test` — executa `node --test tests/*.test.js`
- `npm start` — inicia o serviço Express (`src/service/server.js`)
- `npm run job` — executa o job de curadoria (`src/job/main.js`)
- `npm run token-check` — executa o job de checagem de token (`src/job/tokenCheck.js`)
- `make build deploy-service deploy-job` — build Docker no Cloud Build + deploy do Cloud Run Service e Cloud Run Job
- `make deploy` — build + deploy completo (service, job, token-check, workflow, scheduler)
