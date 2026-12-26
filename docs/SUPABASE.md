# openGym no GitHub Pages com Supabase

## Como funciona

```
Navegador ── GitHub Pages (app, imagens dos exercícios)
    │
    └── Supabase: Edge Function "opengym"  (api/ e mcp/, o mesmo código do Docker)
             ├── Postgres, schema opengym   (o que seriam os arquivos de ./data)
             ├── Storage, bucket opengym    (fotos, vídeos e sons, privado)
             └── pg_cron                    (temporizadores, lembretes, webhooks)
```

- `api/host.js` reúne o que difere entre Node e Supabase. No Docker nada muda.
- `supabase/edge/` é a camada do Supabase. Cada requisição é uma transação: lê o que mudou, roda em memória e grava com verificação de versão. Se outra instância gravou antes, a requisição é refeita.
- `supabase/functions/opengym/index.js` é gerado por `node supabase/edge/build.mjs`. Não edite à mão.
- O login não usa o Supabase Auth. As contas são do próprio openGym (chave de acesso, senha ou provedor OIDC), porque convites, recuperação, pareamento de celular e treinadores dependem delas.

## Publicar

1. **Projeto.** Crie um projeto no Supabase. Para uso no Brasil, a região `sa-east-1` (São Paulo) mantém os dados no país e reduz a espera.
2. **Endereços.** Se o app não for ficar em `rodrigosilvacio.github.io/claude-opengym`, ajuste `ORIGIN`, `RP_ID`, `BASE_PATH` e `VAPID_SUBJECT` em `supabase/config.mjs` e rode `cd supabase/edge && npm ci && node build.mjs`. Trocar `RP_ID` depois invalida as chaves de acesso já criadas.
3. **Banco e função.** Pela CLI:

   ```bash
   npx supabase login
   npx supabase link --project-ref <ref-do-projeto>
   npx supabase db push
   npx supabase functions deploy opengym --use-api --no-verify-jwt
   ```

   Ou pelo workflow **Publicar no Supabase**, com os segredos `SUPABASE_ACCESS_TOKEN` e `SUPABASE_DB_PASSWORD` e a variável `SUPABASE_PROJECT_REF`.
   Em um projeto que já tem outros apps, `db push` recusa, porque o histórico de migrações é um só. Nesse caso, rode os arquivos de `supabase/migrations/`, em ordem, no SQL Editor, e desmarque a opção do banco no workflow. Tudo fica no schema `opengym`, no bucket `opengym` e em três funções `opengym_*`.
4. **Endereço da API.** Em `frontend/.env.pages`: `VITE_API_URL=https://<ref>.supabase.co/functions/v1/opengym`.
5. **Pages.** No GitHub, em Settings > Pages > Source, escolha **GitHub Actions**. O workflow **Publicar no GitHub Pages** faz o resto.
6. **Crie o seu perfil logo.** O primeiro perfil criado vira o administrador da instância. Depois, se ela for só sua ou da sua equipe, defina o segredo `OPENGYM_INVITE_ONLY=1`.

## Configurações

Os valores que não são secretos ficam em `supabase/config.mjs`. Um segredo do projeto (Edge Functions > Secrets) com o prefixo `OPENGYM_` vence: `OPENGYM_INVITE_ONLY=1`. Segredos sem o prefixo são ignorados, porque valem para o projeto todo e podem ser de outro app. Os nomes estão explicados em [SELF_HOSTING.md](SELF_HOSTING.md).

| Para ligar | Defina como segredo |
| :-- | :-- |
| Treinador com IA | nada: configure no app, em Configurações > Admin. A chave é guardada criptografada |
| Strava | `OPENGYM_INTEGRATIONS=webhook,strava`, `OPENGYM_STRAVA_CLIENT_ID`, `OPENGYM_STRAVA_CLIENT_SECRET` |
| Login por provedor (OIDC) | `OPENGYM_OIDC_ISSUER`, `OPENGYM_OIDC_CLIENT_ID`, `OPENGYM_OIDC_CLIENT_SECRET`. Endereço de retorno: `<API>/api/oidc/callback` |
| Só por convite | `OPENGYM_INVITE_ONLY=1` |

O endereço do servidor MCP é `<API>/mcp`, com um token criado em Configurações > Tokens de API.

## Limites conhecidos

- **Treinador com IA:** funciona com provedores por HTTP (Anthropic, OpenAI, Gemini, OpenRouter ou compatível). Claude Code e ChatGPT por linha de comando precisam do Docker. Uma tarefa que passe do tempo máximo da função (cerca de 150 s no plano gratuito, 400 s no pago) é interrompida.
- **Vídeos:** até 45 MB, porque o Storage gratuito aceita arquivos de até 50 MB.
- **Projeto gratuito parado:** o Supabase pausa projetos gratuitos sem atividade. O app continua abrindo e registrando no aparelho, e sincroniza quando o projeto voltar.
- **Páginas HTML da API:** o domínio `supabase.co` entrega HTML como texto puro. O app não depende delas.
- **Tradução:** a interface e os nomes dos exercícios estão em português. Das 5.632 instruções de exercício, 1.324 estão. As outras aparecem em inglês.
- **Imagens de exercício:** 180 px, o máximo que a licença permite em um site.

## Segurança e LGPD

- Peso, medidas, fotos corporais e treinos podem ser dados sobre saúde, que a LGPD trata como sensíveis. Quem abre a instância para outras pessoas é o controlador: defina finalidade, contato e prazo de guarda, e obtenha consentimento.
- As tabelas ficam fora da API pública do Supabase. As três funções RPC só aceitam a `service_role`, que existe apenas dentro das Edge Functions. Em um projeto compartilhado, as outras funções dele também têm essa chave: para isolar de verdade, use um projeto só para o openGym.
- **Sessão no navegador.** O app e a API estão em domínios diferentes, e navegadores bloqueiam cookies de terceiros. Por isso a sessão fica no `localStorage`. Todos os sites em `rodrigosilvacio.github.io` dividem o mesmo `localStorage`: um script malicioso em outro projeto seu nesse endereço conseguiria ler a sessão. Para isolar, use um domínio próprio no Pages (e ajuste `ORIGIN`, `RP_ID` e `BASE_PATH`) antes de criar as contas.
- Excluir a conta no app apaga os dados do banco e do Storage. Cópias de segurança do Supabase seguem a retenção do seu plano.

## Quando algo dá errado

- **Perdi o acesso de administrador.** O comando `recover.js` do Docker não existe aqui. Se houver outro administrador, ele gera um código de recuperação. Por isso, cadastre senha e chave de acesso, ou uma segunda chave.
- **Ver o que aconteceu.** Logs em Edge Functions > opengym > Logs. Registro de atividade em Configurações > Admin.
- **O relógio parou.** `select * from cron.job_run_details order by start_time desc limit 5;` e `select tick_url, last_tick from opengym.meta;`

## Testes

```bash
cd supabase/edge && npm ci && node build.mjs
export PG_URL=postgres://postgres@127.0.0.1:5432/postgres DENO=$(which deno)
node --test test/edge.test.mjs      # SQL real, duas instâncias ao mesmo tempo
node test/upstream.mjs              # os testes do servidor original contra a função
```

`upstream.mjs` lista, com o motivo, os testes que não se aplicam a uma Edge Function.

## Atualizar a partir do openGym original

O primeiro commit do repositório é a versão 1.4.7 original sem mudanças (commit `1160bc0`). Compare com ele para ver só o que esta versão alterou.
