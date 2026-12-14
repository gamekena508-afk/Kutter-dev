# Segurança da fundação — M01

## Limites reais

A fundação não tem transport de rede, launcher de agentes, credenciais,
integração produtiva, ferramentas de shell, acesso a browser, automações
nem conexão automática ao Noni Router. `EngineAdapter` e
`ModelCatalogPort` são apenas interfaces até M04/M05. Não presumir
segurança operacional de subsistemas ainda não implementados.

- `config`: `additionalProperties: false` em todo objeto; defaults
  fechados; transporte IPC privado/autenticado como requisito futuro;
  nenhuma inferência paga/conexão automática; caminho absoluto e fora do Git.
- `policy`: composição deny > ask > allow e sem herança de permissão mais
  ampla, mas sem check de filesystem/commands no M01.
- `event-store`: prepared statements, IDs verificados, JSON limitado,
  rejeição de campos com nomes comuns de segredos, uma transação por lote,
  dados segregados por workspace, WAL e versionamento. Não é proteção
  criptográfica em repouso nem anonimização de payload arbitrário.
- `.gitignore`, `scripts/check-git-safety.mjs`: proíbem rastrear ou
  adicionar arquivos sob data/, backups/, sessions/, credentials/, secrets/,
  artifacts/ e arquivos conhecidos de segredo/DB. Verificação não acessa
  nenhuma pasta protegida do usuário.
- `package-lock.json` + `npm ci --ignore-scripts`: resoluções fixadas,
  sem pós-instalação executada. Licenças diretas em THIRD-PARTY-NOTICES.md.

## Lacunas reconhecidas

M06 deve implementar autorização central no momento da execução,
confirmação por canal confiável, autenticação IPC real, normalização
canônica incluindo symlinks/junctions, proteção contra escape de workspace,
isolamento de subprocessos, quotas e redaction em todas as fronteiras.
M14 deve comprovar a identidade/independência do revisor, não aceitar
um boolean fornecido pelo executor como prova. M16 deve criar curadoria
de memória autorizada (FTS5 está vazio).
O banco SQLite não deve conter credenciais nem dados confidenciais não
sanitizados. As APIs de M01 não substituem revisão de segurança de
aplicações reais.

Não foram lidos ou copiados arquivos de histórico, tokens,
backups, contas do Claude, configurações produtivas ou projetos de terceiros.
Nenhum processo de produção foi encerrado ou reiniciado.
