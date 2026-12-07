# Comandos Stellaris — Bunker do Comando 3D (Supremacy 1914)

Sala de Guerra / Bunker subterrâneo interativo em 3D (WebGL PBR) para **Supremacy 1914**, com:
- **Bunker 3D** com iluminação PBR, bombardeio periódico (tremor + poeira), mesa tática, quadro de guerra e rádio-computador vintage.
- **Visão Geral** (Alocação de Funções + Comparativo de Coalizões).
- **Mapa Tático Interativo** com popup rápido ao clicar em qualquer país e projeção de conquistas.
- **Produção & Gráficos + Calculadora de Combate/Economia**.
- **Sincronização ao vivo por ID da Partida (`📡 ID Live`)** via proxy da API interna da Bytro.

---

## Como publicar de graça no Cloudflare Pages (Site + Proxy juntos)

1. Acesse [dash.cloudflare.com](https://dash.cloudflare.com) → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
2. Selecione este repositório (`comandos-stellaris-bunker-3d`).
3. Nas configurações de build:
   - **Framework preset:** `None`
   - **Build command:** *(deixe vazio)*
   - **Build output directory:** `/` *(ou deixe vazio)*
4. Clique em **Save and Deploy**.

Pronto! O Cloudflare Pages publica automaticamente:
- O **Bunker 3D** em `https://<seu-projeto>.pages.dev/`
- O **Proxy Bytro** em `https://<seu-projeto>.pages.dev/api/game/<ID>` (via `functions/api/game/[id].js`), já detectado automaticamente pelo botão **`📡 ID Live`**.

> **Opcional (`BYTRO_USER_AUTH`):** se a Bytro exigir um token de sessão atualizado, vá em **Settings → Environment variables** no Cloudflare Pages e adicione `BYTRO_USER_AUTH`.

---

## Como rodar localmente (opcional)

```bash
node bytro-proxy/server.mjs
```
Depois acesse `http://localhost:3000/`.
