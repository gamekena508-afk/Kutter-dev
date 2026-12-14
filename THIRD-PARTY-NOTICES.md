# Third-party notices — M01

The source in this repository is original and MIT licensed. The following
dependencies are **not vendored**; they are installed from npm according to
the committed package-lock.json, and keep their own licenses.

| Direct dependency | Version (pinned) | License | Purpose |
|---|---|---|---|
| typescript | 5.9.3 | Apache-2.0 | Compilation |
| @types/node | 24.10.1 | MIT | Node runtime type definitions |
| ajv | 8.20.0 | MIT | JSON Schema configuration validation |

Node.js 24 and its built-in node:sqlite module are provided by the runtime,
not copied into this repo. Their licensing is governed by the Node.js
distribution. The transitive dependency versions and integrity digests are
recorded in package-lock.json; review dependency notices/SBOM at release time.

**Not imported or bundled in M01:** OpenCode (MIT), DeepSeek Harness (MIT),
Hermes Agent (MIT), Browser Harness (MIT), Playwright MCP (Apache-2.0),
Tauri (MIT OR Apache-2.0). They remain integration candidates, not dependencies.
Claude and Antigravity code/brands are not included.

## Dependências adicionadas durante o Tópico 1 (ainda não homologado)

| Dependência | Versão fixada | Licença npm | Finalidade |
|---|---|---|---|
| React | 19.2.0 | MIT | Interface do desktop |
| React DOM | 19.2.0 | MIT | Renderizador de interface |
| Vite | 7.3.8 | MIT | Build/frontend DEV |
| @tauri-apps/api | 2.9.0 | Apache-2.0 OR MIT | IPC desktop |
| @tauri-apps/cli | 2.13.0 | Apache-2.0 OR MIT | Build desktop |
| @tauri-apps/plugin-dialog | 2.4.2 | MIT OR Apache-2.0 | Seletor de arquivos |
| @vitejs/plugin-react | 5.1.0 | MIT | React/Vite |
| @types/react, @types/react-dom | 19.2.7, 19.2.3 | MIT | Tipagens |
| playwright-core | 1.65.0 | Apache-2.0 | Driver do benchmark local. A fixture usa o navegador instalado no sistema. |

## Edição pública V08

O OpenCode (MIT, https://github.com/anomalyco/opencode) é referência e integração externa opcional; não é vendorizado nesta distribuição. Os componentes originais do Kutter permanecem MIT. A árvore npm usa dependências sob MIT, Apache-2.0, MIT OR Apache-2.0, ISC, BSD-3-Clause e CC-BY-4.0 (caniuse-lite); os pacotes originais apps/desktop e packages/browser integram o projeto MIT. Cada pacote instalado mantém sua licença e avisos; nenhum node_modules é publicado. Auditoria do npm nesta edição retornou zero vulnerabilidades conhecidas. A distribuição é de código-fonte, não de binários nativos.

O Cargo.lock mantém dependências Rust resolvidas localmente; antes de uma release é obrigatório gerar avisos completos das crates, auditar o SBOM e aprovar a licença de cada artefato distribuído. Não há código de Claude/Antigravity copiado. O aviso baixo em esbuild 0.27.7 foi corrigido durante o Tópico 3: esbuild 0.28.2, auditoria npm sem vulnerabilidades conhecidas em 11/12/2026. Não se expõe Vite à rede por padrão.
