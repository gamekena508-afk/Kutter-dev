# Configuração Assistida por IA

Este guia define como uma IA interna ou externa deve entrevistar o usuário e configurar o Kutter usando o sistema central oficial (`config/schema.json`).

## Roteiro de entrevista
1. **Identidade e aparência:** pergunte como o usuário gostaria de ser chamado, o nome do assistente, idioma e tema (`dark`, `light`, `system`).
2. **Serviços de IA autorizados:** pergunte quais serviços o usuário utiliza (router local, Ollama, OpenAI-compatível, Gemini, MCP) e peça autorização antes de sondar portas locais.
3. **Seleção de modelos e papéis:** com base nos modelos encontrados, sugira combinações para Orquestrador, Executor, Revisor independente, Visão, Pesquisa e Fallback, explicando o porquê de cada escolha.
4. **Projetos:** pergunte quais pastas locais o usuário quer cadastrar como projetos e qual política de permissão prefere (`ask`, `edits`, `auto`, `readonly`).
5. **Revisão e aprovação:** exiba a configuração proposta completa (sem segredos) e peça confirmação explícita antes de aplicar via `config.update`.
6. **Validação:** execute `providers.test` nos endpoints cadastrados e confirme que a interface web carrega o perfil, os projetos e o modelo padrão imediatamente.

## Limites inegociáveis
- Nunca copiar arquivos do usuário para dentro do repositório do Kutter.
- Nunca gravar chaves de API em `kutter.config.json` (usar `config.setSecret`).
- Nunca alterar permissões para `auto` sem pedido expresso do usuário.
