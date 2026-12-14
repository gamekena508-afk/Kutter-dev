# Edição pública V08 — preparação e sincronização

O repositório público tem histórico independente. A árvore foi preparada por lista de inclusão a partir do código da V07 e do Optimization Engine. Nenhum histórico Git anterior, banco de dados, conversa, credencial, configuração pessoal, captura de tela antiga, cache ou dependência instalada foi copiado para a distribuição. Os únicos arquivos de imagem são os ícones originais gerados por `scripts/generate-icon.py`.

## Portabilidade e isolamento

- Porta padrão 1421; cookie de autenticação independente.
- Diretório padrão de dados KutterDev, separado de instalações anteriores. Não apontar KUTTER_DATA_DIR para dados de outra instalação sem autorização.
- Catálogo de rotas inicial vazio. Metadados próprios opcionais em arquivo externo apontado por KUTTER_CATALOG_PATH. Fixtures de testes são independentes de contas.
- Modelos descobertos são mostrados quando não há rotas auditadas; continuam identificados como experimentais.
- Configuração e verificação de APIs externas existem; inferência direta continua pendente. O transporte utiliza router local compatível.

## Homologação

Instalação nova com npm ci --ignore-scripts; 137 testes aprovados, schema e segurança Git verificados; build web aprovado. Teste visual V07 com router sintético aprovado, incluindo perfil, Thinking, persistência, pesquisa e Studios. Teste sem router disponível: perfil configurado, nenhuma sessão ou modelo inicial, zero inferências e erros de página. Teste HTTP do Optimization Engine: 11 chamadas sintéticas, uma consulta de catálogo, estimativa final de 26.716 para 5.595 tokens. Não é medição de economia real de provedor.

Auditoria npm reportou zero vulnerabilidades conhecidas no momento da preparação. Licença MIT cobre o código original; dependências mantêm licenças próprias. OpenCode é creditado e não é distribuído como binário. Não há homologação completa de todas as plataformas, de todas as rotas nativas ou de binários Rust.

## Atualizações futuras

1. Trabalhe na árvore pública ou importe seletivamente arquivos de código e documentação da implementação privada. Nunca importe .git, configurações reais, dados, logs, capturas ou arquivos ignorados.
2. Revise o diff, URLs, metadados, referências pessoais, segredos e licenças. Verifique arquivos novos e o índice Git antes de cada commit.
3. Execute npm run verify, npm run web:build e os testes integrados pertinentes usando dados temporários e provedores sintéticos.
4. Commit e push somente a partir desta árvore pública. Não adicione o remoto público à instalação privada nem publique seu histórico.
