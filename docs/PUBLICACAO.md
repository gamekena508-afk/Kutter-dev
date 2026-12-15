# Edição pública — atualização V08

A árvore pública mantém histórico independente, porta 1421, diretório KutterDev, catálogo inicial vazio e possibilidade de catálogo externo. A sessão técnica local passou a ser automática, preservando validação de origem, CSRF, escopo de ferramentas e loopback. Foram importadas seletivamente as mudanças de interface CLI-first, favicon, contexto por modelo e metadados de Thinking, sem importar contas, catálogos pessoais ou dados de produção.

As 16 imagens em docs/images foram capturadas da aplicação compilada em uma instância isolada, com provedor HTTP sintético e projeto de demonstração. Caminhos locais foram ocultados. O ensaio visual detectou e corrigiu um limite de eventos do Inspector (250 solicitado, 200 permitido).

## Validação
- Build web: aprovado.
- 141 testes automatizados: aprovados após adaptar a expectativa ao catálogo de fixture público.
- Schema regenerado e verificado; segurança Git verificada.
- Capturas no Chrome: 16, sem erros de página coletados.

Não confundir testes sintéticos com homologação de todos os provedores ou automação completa. Preservar os remotos públicos existentes, revisar alterações e capturas antes de publicar, nunca importar credenciais, histórico privado, logs, bancos, caches ou backups.
