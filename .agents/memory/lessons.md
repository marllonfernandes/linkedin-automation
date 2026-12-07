# Lições Aprendidas e Armadilhas Conhecidas

- **Testes HTTP em `tests/serviceApp.test.js`:** O arquivo usa `app.listen(0, "127.0.0.1")` + `fetch` local, o que falha com `EPERM` dentro de sandboxes sem rede loopback; executar `npm test` com permissão de loopback quando rodar em ambiente restrito.
- **Autenticação GCP no deploy (`Makefile`):** `make build deploy-service deploy-job` requer sessão `gcloud` ativa (`gcloud auth login`); se expirada, o `gcloud builds submit` falha imediatamente antes do deploy.
- **Índices do Firestore:** Queries simples (`where("status", "==", ...)` ou `where("run_id", "==", ...)`) sem `orderBy` composto evitam necessidade de criar índices manuais no Firestore.
- **Segurança pré-push/deploy:** Sempre validar `npm audit --audit-level=high` e `npm test` antes de `git push` ou `make deploy`.
