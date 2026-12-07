# Decisões Arquiteturais (ADRs)

## ADR-001 — Idempotência de artigos e publicação atômica via Firestore
- **Contexto:** Execuções recorrentes do Job de curadoria e retries de HTTP/Workflows poderiam duplicar rascunhos ou publicações no LinkedIn.
- **Decisão:**
  - `tryClaimArticle` usa `docRef.create()` em `processed_urls` (chave = SHA-256 da URL normalizada).
  - `claimForPublish` usa `runTransaction` no Firestore para transição atômica `approved` → `publishing`.

## ADR-002 — Fila `saved` no Firestore + fallback de publicação direta
- **Contexto:** Uma execução do Cloud Workflows possui um único `callback_url`. Quando 2 rascunhos são enviados e o 1º é aprovado, o Workflow publica e encerra a execução, deixando o 2º rascunho sem callback ativo.
- **Decisão:**
  - Adicionado status `saved` (`⏳ Guardar p/ depois` no Telegram) e `expired`.
  - `listSavedDrafts` consulta `where("status", "==", "saved")` e ordena em memória por `saved_at`/`created_at` (evita exigir índice composto no Firestore).
  - `runCurationJob` reaproveita até `MAX_SAVED_DRAFTS_PER_RUN` (padrão `1`) antes de buscar novos feeds RSS, renovando `run_id`, `callback_url` e `approval_token`, e expirando itens além de `SAVED_DRAFT_TTL_DAYS` (padrão `14`).
  - Se o usuário aprovar um `pending` antigo cujo `callback_url` falhar, `processDecision` faz fallback direto para `publishDraftById` usando a mesma transação `claimForPublish`.
