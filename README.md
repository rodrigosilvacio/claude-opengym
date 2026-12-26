# openGym em português, no GitHub Pages com Supabase

Registro de treinos e peso corporal, em português do Brasil, sem servidor para administrar: o app fica no GitHub Pages e a API roda em uma Edge Function do Supabase, com os dados no Postgres e as fotos no Storage do seu projeto.

**App:** https://rodrigosilvacio.github.io/claude-opengym/

É uma adaptação do [openGym](https://github.com/DuarteSantos8/openGym), de Duarte Santos e colaboradores, a partir da versão 1.4.7. O README original está em [README.en.md](README.en.md).

## O que muda em relação ao original

| | openGym original | Esta versão |
| :-- | :-- | :-- |
| App | nginx em Docker | GitHub Pages |
| API | Node em Docker | a mesma API, em uma Edge Function do Supabase |
| Dados | arquivos em `./data` | Postgres (schema `opengym`) e Storage |
| Idioma inicial | inglês | português do Brasil |
| Painel de administração | inglês, italiano, chinês | também em português |

O código do servidor é o mesmo, não uma reescrita. É o que mantém login por chave de acesso, sincronização, treinadores, comunidade, Treinador com IA, notificações, integrações, tokens de API e servidor MCP funcionando do mesmo jeito.

## Como publicar o seu

Passo a passo, limites, segurança e LGPD em [docs/SUPABASE.md](docs/SUPABASE.md).

## Licença

O código é [AGPL-3.0-or-later](LICENSE): quem oferece uma versão modificada pela rede precisa oferecer também o código dela. As imagens e animações dos exercícios **não** são AGPL: são da Gym visual e têm condições próprias, em [NOTICE.md](NOTICE.md). Leia antes de qualquer uso comercial.
