# Procedimento de publicação do Kutter-dev

## V09 — execução ao vivo, capturas e análise

A edição pública mantém histórico Git independente, porta local **1421**, armazenamento **KutterDev**, catálogo de modelos inicial vazio e suporte ao catálogo externo indicado por **KUTTER_CATALOG_PATH**. O Inspector inicia na própria origem pública. A sessão técnica local continua automática e protegida por loopback, validação de Host/Origin, CSRF e permissões de ferramenta. Não exponha a aplicação à rede.

Esta atualização reúne o fluxo de execução ao vivo, ferramentas e seus resultados, Planner/Executor/Orquestrador com permissões explícitas, edição e terminal inspecionáveis, imagens com proveniência, análise no modelo ativo capaz e retomada visual após recarregar. Um alvo indisponível, uma recusa do operador e uma incompatibilidade de modelo não são a mesma coisa. Resultado parcial não é marcado como sucesso.

### Verificação desta atualização

- Instalação limpa com lockfile, compilação TypeScript e web, **230 testes automatizados**, checagem de schema e segurança Git.
- Navegador headless real, em workspace descartável, com modelo de teste determinístico. A aba fictícia foi aberta no Inspector com autorização explícita. A captura reutilizou essa aba, sem URL nova, e o SHA-256 do PNG de 1000 × 760 coincidiu na abertura, no artefato servido e na análise. A interface restaurou imagem e resposta após recarregar; outra sessão não conseguiu acessar o artefato.
- Em uma prova separada com Luna real pelo roteador local existente, a URL sintética exata foi informada: captura e análise passaram em três passos e duas ferramentas, sem aprovação adicional, com o mesmo SHA-256 e restauração ao recarregar. Uma primeira tentativa sem URL com o modelo real escolheu um destino diferente e não capturou; a prova de reutilização sem URL foi com o modelo de teste.
- Pedido de captura nativa do Windows retornou **desktop_capture_unavailable**, sem produzir imagem e sem substituir silenciosamente pelo navegador. Não há suporte anunciado a captura do desktop nativo neste fluxo.
- As três imagens em **docs/images/v09/** mostram a aplicação compilada: interface, análise e Inspector. A página, o projeto e os resultados de modelo das imagens são sintéticos. O teste valida o fluxo, não mede tempos de inferência nem homologa todos os provedores.

Para reproduzir a demonstração, com Chrome/Edge instalado, compile e rode **node scripts/verify-public-visual-demo.mjs --screenshots caminho-de-saida**. O script usa uma nova porta de loopback e estado descartável. Sem a opção de modelo real, não usa roteador pessoal; não testa a janela do operador.

### Antes de atualizar o remoto público

1. Partir do último commit público; confirmar o remoto e o branch. Não mesclar histórico privado nem ramas de trabalho não relacionadas.
2. Transferir apenas arquivos da lista explícita de código, testes, documentação e imagens novas verificadas. **Não** importar estado real, sessões, backups, segredos, caminhos pessoais, catálogos de produção, logs ou imagens do operador.
3. Rodar as verificações e revisar a lista de arquivos preparados, os avisos de licença e cada captura. Publicar só por avanço normal, sem forçar o remoto.

## V08 — histórico

O lançamento público anterior introduziu a interface CLI-first, sessão local automática, favicon, indicador de contexto e metadados de Thinking. Foram validados 141 testes automatizados, schema, segurança Git e 16 capturas isoladas, preservadas na galeria histórica. O ensaio visual corrigiu o limite de eventos no Inspector de 250 para 200.
