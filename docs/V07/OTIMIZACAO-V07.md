# Kutter V07 — Optimization Engine: registro de implementação e descobertas

Data: 2026-12-14. Escopo: checkout local do harness; nenhuma publicação, nenhuma alteração no router de produção ou nas conversas do usuário. A V07 já tinha trabalho concorrente não commitado; os arquivos compartilhados foram alterados por blocos pontuais. Não confundir este relatório com homologação de todos os provedores.

## 1. Descobertas verificadas no código e correções

| ID | Descoberta | Ação implementada / decisão | Evidência |
| --- | --- | --- | --- |
| D01 | O fluxo real de chat enviava um system prompt agregado, memórias recentes e até 30 mensagens a cada chamada. | Montador seletivo universal em packages/inspector/src/context.mjs; 24.000 caracteres de histórico recente, até 16 mensagens, mais recuperação lexical de até 3 mensagens antigas completas/6.000 caracteres; mantém a solicitação atual integral. | tests/optimization-v07.test.mjs; evidência E2E. |
| D02 | O gateway carregava todas as mensagens do banco para montar contexto. | SessionStore.recentMessages consulta uma janela de 100 registros e conta total, sem alterar o histórico original. | Teste de 110 mensagens com 100 carregadas e 110 preservadas. |
| D03 | Memória variável era colocada antes das Skills; prejudicava prefixo reutilizável. | Ordem estável: política efetiva, módulos habilitados, Skills selecionadas ordenadas; memória e aviso de janela depois. SHA-256 para detectar alterações do prefixo. | Teste com solicitações/memórias diferentes e política alterada. |
| D04 | Módulos exatamente repetidos eram concatenados. | Deduplicação SHA-256 do conteúdo de módulos; política vem primeiro, não é removida. Não há deduplicação semântica. | Teste de dois módulos iguais. |
| D05 | Memórias não relacionadas ocupavam a entrada; algumas podem ser preferências importantes. | Seleção de notas ativas por sobreposição lexical, com prioridade às camadas SOUL/USER; hipóteses, inválidas e arquivadas excluídas. Notas opcionais relevantes limitadas a quatro e 6.000 caracteres. | Teste de memória pessoal preservada e memória irrelevante excluída. Limitação: janela local de até 100 notas, sem busca semântica/FTS global nesta etapa. |
| D06 | Skills.match carregava lista e conteúdo de todas as revisões ativas e rascunhos antes de verificar gatilhos. | Consulta apenas metadados de cabeças ativas, lê e valida o SHA-256 do SKILL.md quando gatilho corresponde; mantém conflitos e escopo de projeto. | Teste com Skill não relacionada corrompida e Skill solicitada corrompida. |
| D07 | Consulta repetida a /v1/models na validação de visão e Thinking. | CatalogCache em memória: TTL 15 s, single-flight, cópias isoladas, invalidação em falha HTTP, nenhuma resposta offline armazenada. Atualização manual e models() padrão sempre consultam o router; validação interna usa TTL. | Testes unitários e cliente HTTP local com 2 inferências e 1 GET. |
| D08 | Banco de telemetria já tinha cache_tokens, mas o chat não o registrava. | normalizeUsage identifica formatos observados e alimenta cache_tokens e TTFT; agregação distingue ausência de zero. Sem estimar preço. | Testes de OpenAI-compatible, DeepSeek, Anthropic, Gemini, ausência e valor inválido; SQLite. |
| D09 | Alguns provedores só enviam uso em chunk SSE específico; a API não deve receber parâmetros desconhecidos. | Acumula métricas parciais de streaming; stream_options.include_usage apenas se capacidade anunciada explicitamente no catálogo já consultado. Sem nova consulta para tentar descobrir, sem retries de inferência. | E2E com dois chunks de usage e campo anunciado. |
| D10 | Inspector podia descartar o evento inteiro ao ultrapassar 32 KB. | Mantém métricas de otimização e omite a prévia grande com sinalização; Inspector mostra consumo informado, cache lido, gravação, tokens não reutilizados, TTFT, contadores do catálogo e redução estimada. | E2E de 11 requisições com contexto grande. |
| D11 | AgentStudio montava histórico inteiro que depois descartava e truncava arbitrariamente a concatenação de system prompts a 16.000 caracteres. | Delegação somente leitura monta módulos sem histórico, política review/readonly e preserva os blocos system; não trunca silenciosamente a política. | Testes de regressão; homologação real multiagente ainda pendente. |
| D12 | V07 registra provedores personalizados e testa catálogos, mas server.mjs instancia somente NoniClient e as inferências passam por /v1/chat/completions. | Otimização universal cobre as rotas atuais por Noni. Endpoint loopback explícito KUTTER_NONI_URL para instância isolada. Não anunciamos suporte direto nativo de APIs apenas cadastradas. | Código do gateway, config/store.mjs, v07-handlers.mjs. |
| D13 | Teste de regressão detectou catálogo antigo depois de troca para offline. | Separar atualização explícita (fresh) da validação interna TTL. Teste antigo mantido sem alteração. | tests/kutter-startup-catalog.test.mjs passou após correção. |
| D14 | Estimativa do inventário de contexto não é o mesmo que payload efetivamente preparado. | Inspector indica estimativa da requisição otimizada quando há sessão; inventário permanece distinguível. Anexos textuais acrescentados à estimativa; custo visual desconhecido. | Build TypeScript e E2E. |

## 2. Compatibilidade e descobertas de documentação por provedor

Pesquisa documental em 2026-12-14; cada linha descreve capacidade da API de origem, não prova de que Noni a repassa. Não inferir suporte pelo nome do modelo. Cache de provedor reutiliza computação de prefill/KV; não implica ausência de envio HTTP, gratuidade ou aumento de velocidade de geração de saída.

| Serviço | Mecanismo documentado | Implementação nesta rodada |
| --- | --- | --- |
| OpenAI | Prefixo e caching automático em modelos elegíveis; uso em prompt_tokens_details.cached_tokens / input_tokens_details.cached_tokens; prompt_cache_key depende do modelo. | Prefixo estável, normalização. Não forçamos chave de cache ou retenção. |
| Anthropic | cache_control conforme API/modelo; cache_read_input_tokens e cache_creation_input_tokens; input_tokens nativo exclui leitura/gravação. | Normalização (inclui leitura/gravação no total nativo quando ambos observados); ativação explícita não enviada pelo protocolo Noni não homologado. |
| Gemini | Cache implícito e recursos explícitos conforme geração/modelo; uso cachedContentTokenCount em usageMetadata. | Normalização quando o router repassa o formato; não criar caches remotos nem assumir compatibilidade de todos os modelos. |
| DeepSeek | Reutilização automática de prefixos; prompt_cache_hit_tokens e prompt_cache_miss_tokens. | Normalização e prefixo estável. |
| Groq | Cache em modelos elegíveis, métrica prompt_tokens_details.cached_tokens. | Normalização e prefixo estável. |
| Mistral | Prompt caching em endpoints/modelos compatíveis, prompt_cache_key conforme documentação. | Prefixo estável, normalização do formato compatível; chave não injetada. |
| Alibaba/Qwen | Cache implícito ou explícito por modelo/endpoint. | Prefixo estável e normalização dos formatos conhecidos; nenhum cache_control genérico. |
| OpenRouter | Afinidade de roteamento e cache de upstream; cache de resposta é recurso distinto. | Respeita rota selecionada; não altera conta/router nem assume afinidade interna. |
| vLLM | Automatic Prefix Caching reutiliza KV cache no servidor se habilitado. | Prefixo estável no cliente; configuração do servidor de inferência fora deste escopo. |
| Cloudflare, NVIDIA, alias, demais | Compatibilidade depende do endpoint e hospedagem. | Redução universal de contexto e leitura de métricas quando presentes. Ausência = desconhecido. |

Fontes oficiais:
- https://developers.openai.com/api/docs/guides/prompt-caching
- https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- https://ai.google.dev/gemini-api/docs/caching
- https://api-docs.deepseek.com/guides/kv_cache/
- https://console.groq.com/docs/prompt-caching
- https://docs.mistral.ai/inference/conversations/advanced/prompt-caching
- https://www.alibabacloud.com/help/en/model-studio/context-cache
- https://openrouter.ai/blog/tutorials/prompt-caching-sticky-routing/
- https://docs.vllm.ai/en/stable/features/automatic_prefix_caching/
- https://agentskills.io/specification
- https://aider.chat/docs/repomap.html
- https://developers.openai.com/api/docs/guides/latency-optimization

## 3. Validação reproduzível

- `node --test tests/optimization-v07.test.mjs`: nove testes aprovados. Fixture local de histórico: 36.894 -> 5.597 tokens estimados (84,83% de redução), política e mensagem atual preservadas, uma mensagem histórica relevante recuperada. Não é tokenizer real nem prova de qualidade de modelo.
- `node scripts/verify-optimization-v07-e2e.mjs`: servidor web autenticado real do Kutter, banco temporário, router HTTP sintético local; 11 inferências simuladas e um GET de modelos; 26.716 -> 5.595 tokens estimados na última requisição (79,06%); 16 mensagens omitidas do payload, original preservado na sessão; metadados sintéticos 9.000 entrada / 7.500 cache / 2 saída persistidos em SQLite. Evidência em `docs/V07/evidencias/OTIMIZACAO-E2E.json`. TTFT de fixture não representa rede/modelo real.
- `npm run web:build`: compilação da interface real aprovada na rodada anterior; repetir após a última modificação.
- O teste geral inicial apresentou 136/137; falha de catálogo offline corrigida, teste específico novamente aprovado. **Resultado final: 137/137 testes**, TypeScript, schema, Git safety (arquivos da árvore original verificados) e build web aprovados. Logs locais: .cache/optimization-v07-verify-final.log e .cache/optimization-v07-build-final.log.

### Consulta real do catálogo — somente leitura

O catálogo de produção original foi omitido desta edição pública. Nenhum modelo é presumido disponível; consulte o catálogo da instalação e execute a homologação autorizada. A evidência HTTP incluída é sintética.

Para homologação individual, o script `scripts/benchmark-provider-cache-v07.mjs` exige `--route <id-exato> --approve-live` e executa duas chamadas reais com prefixo sintético idêntico, verificando a rota online, resposta curta, duração e uso recebido. Não calcula preço nem pressupõe primeira chamada cold; exige decisão humana sobre custo e retenção. Foi criado, não executado contra upstream.

## 4. Estado das missões do plano OPT

| Missão | Estado nesta rodada |
| --- | --- |
| OPT-00 | Baseline estimado reproduzível em fixture; benchmark real por rota pendente. |
| OPT-01/02/03 | Montador universal, deduplicação exata e prefixo estável integrados. |
| OPT-04 | Cache de catálogo local implementado; cache geral de artefatos e índices ainda pendente. |
| OPT-05 | Normalização de métricas multi-formato e negociação conservadora de stream usage; adaptadores nativos para cache explícito pendentes. |
| OPT-06 | Métricas de chat principal, cache lido e TTFT persistidos; gravação/não reutilizados no Inspector; métricas de todos os subagentes e custos reais pendentes. |
| OPT-07 | Janela limitada + recuperação lexical exata; compactação semântica/checkpoints validados pendentes. |
| OPT-08 | Skills autorais carregadas sob demanda por gatilhos; pesquisa de ferramentas e recursos auxiliares não integrada. |
| OPT-09/10/11 | Tool search, repository map com índice incremental, compressão de outputs do loop de ferramentas pendentes. O chat principal ainda não executa tool calls autônomas. |
| OPT-12 | Memória seletiva lexical, sem embeddings ou consulta FTS completa. |
| OPT-13 | Preservação da rota explicitamente escolhida; sessão remota/afinidade real dependem de API e router, pendentes. |
| OPT-14 | Orçamentos de caracteres e mensagens; orçamento adaptativo por tokenizer/modelo/mission ainda pendente. |
| OPT-15 | Single-flight de consultas repetidas; paralelismo de ferramentas e prevenção de loops do agente executor pendentes. |
| OPT-16 | Indicadores na aba Contexto existente; indicador compacto no compositor ainda pendente. |
| OPT-17 | Guia de manutenção/Skill de auditoria em docs/V07/context-efficiency/SKILL.md. |
| OPT-18 | Formatos normalizados e teste HTTP simulado; homologação de cache nativo por rota não realizada. Não gastar cotas reais indiscriminadamente. |

## 5. Regras de segurança e próximos critérios

Não colocar segredos, prompts pessoais ou hashes ligados a dados pessoais em cache público; nenhuma resposta de IA ou operação mutável é reaproveitada automaticamente. A janela de histórico não equivale à compactação sem perdas: detalhes antigos podem precisar de recuperação ou nova informação. Verificar qualidade em tarefas longas com critérios objetivos antes de reduzir mais o orçamento. Uma API stateless precisa dos dados necessários a cada inferência; hash ou delta isolado não substituem contexto. Cache hits e preços precisam de prova por rota, nunca de inferência a partir do nome. Para homologação real, escolher rota e orçamento autorizados, comparar cold/warm com prefixo idêntico, registrar métricas e respostas curtas e distinguir cobrança, estimativa e observação.
