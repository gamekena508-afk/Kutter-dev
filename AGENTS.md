# AGENTS.md — Ponto de entrada para agentes de IA externos no Kutter

Este repositório é o **Kutter — Open Intelligence Harness** (Web Local, licença MIT). Qualquer agente de programação externo (Claude Code, Codex, Antigravity, Cursor, Gemini CLI ou similar) pode configurar o ambiente do usuário **sem modificar o código-fonte do Kutter desnecessariamente**.

## Regras obrigatórias de segurança e conduta
1. **Nunca extrair segredos automaticamente:** não leia cookies do navegador, tokens privados, chaves em `.env` de outros projetos nem senhas do sistema sem autorização explícita.
2. **Segredos sempre isolados:** chaves de API vão exclusivamente em `<KUTTER_DATA_DIR>/secrets.local.json` (via RPC `config.setSecret`), **nunca** em `kutter.config.json` nem dentro deste repositório.
3. **Sem dados pessoais no repositório:** projetos pessoais, conversas, memórias e caminhos locais do usuário ficam apenas em `<KUTTER_DATA_DIR>` (padrão no Windows: `%LOCALAPPDATA%\KutterDev`; Linux/macOS: `~/.local/share/KutterDev`).
4. **Aprovação antes de aplicar:** apresente sempre a proposta de configuração ao usuário e peça aprovação explícita antes de gravar alterações.
5. **Não deletar arquivos do usuário:** nunca remova pastas ou arquivos de projetos cadastrados; o Kutter referencia pastas originais sem copiar arquivos.

## Procedimento passo a passo para configurar o Kutter para um usuário
1. Leia `docs/CONFIGURACAO.md` e `docs/CONFIGURACAO-ASSISTIDA.md` e confira o contrato em `config/schema.json`.
2. Pergunte ao usuário:
   - Como deseja ser chamado e qual o nome do assistente, idioma e tema (`dark`, `light` ou `system`).
   - Quais serviços de IA autoriza verificar (router local, Ollama, APIs compatíveis, servidores MCP).
   - Quais modelos e papéis deseja habilitar (Orquestrador, Executor, Revisor, Visão, Pesquisa, Fallback).
   - Quais pastas locais deseja cadastrar como projetos (com modo e permissões individuais).
3. Descubra apenas os serviços autorizados (via `config.discover` ou teste HTTP local autorizado).
4. Gere a configuração compatível com `config/schema.json`, usando `config/examples/` como referência.
5. Apresente o resumo claro da proposta, solicite aprovação do usuário e aplique usando o sistema central (`config.update` / `<KUTTER_DATA_DIR>/kutter.config.json`).
6. Teste as conexões (`providers.test`), valide `npm run verify` se houve qualquer ajuste técnico, e confirme que a interface web exibe imediatamente as configurações aplicadas.
