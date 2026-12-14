# Configuração do Kutter (Manual e Automática)

O Kutter utiliza uma **fonte única de verdade** para todas as configurações (`<KUTTER_DATA_DIR>/kutter.config.json`), validada pelo contrato oficial `config/schema.json`, com histórico automático de versões em `<KUTTER_DATA_DIR>/config-history/` e cofre de segredos separado em `<KUTTER_DATA_DIR>/secrets.local.json`.

## 1. Primeira inicialização
Ao abrir o Kutter pela primeira vez (`ABRIR-KUTTER.cmd` ou `npm run web`), o assistente oferece três caminhos:
- **Configuração manual:** define perfil, idioma, tema, provedores, modelos e projetos diretamente.
- **Configuração automática:** verifica apenas os serviços locais autorizados (Router local, Ollama `127.0.0.1:11434`, API compatível informada, CLIs instaladas) e importa os modelos disponíveis.
- **Configuração assistida por IA:** entrevista guiada que gera uma proposta completa para revisão e aprovação antes de aplicar.

## 2. Configuração manual via interface
- **Perfil:** `Configurações → Perfil` (nome, nome do assistente, idioma, tema, estilo de comunicação, instruções pessoais, autonomia).
- **Provedores e modelos:** `Configurações → Provedores e modelos` (adicionar endpoints, testar conexão, guardar chaves no cofre local isolado, escolher modelo padrão).
- **Projetos:** barra lateral `Projetos` (referencia a pasta original sem copiar arquivos; define modelo preferencial, modo, permissões, arquivos fixados e escopo de memória).
- **Agentes, Prompts e Skills:** administráveis diretamente nas áreas dedicadas, **mesmo sem sessão de chat aberta**.

## 3. Histórico, rollback e exportação segura
Em `Configurações → Histórico e exportação`:
- Toda alteração grava um snapshot anterior recuperável com um clique (`config.restore`).
- `Exportar configuração segura` remove chaves de API e caminhos privados antes de gerar o JSON.
