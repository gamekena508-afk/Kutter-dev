# Kutter-dev — Open Intelligence Harness

**Sua inteligência. Seus projetos. Suas regras.**

Kutter é um harness de IA de código aberto (MIT), com interface web local CLI-first. Em vez de esconder a execução atrás de um chat, reúne modelos, contexto, ferramentas, projetos, agentes, Prompts, Skills e memória em um ambiente inspecionável. Foi concebido para aproveitar provedores gratuitos e franquias já disponíveis, sem depender de um único fornecedor.

![Execução ao vivo na edição pública V09](docs/images/v09/01-interface-v09.png)

*Build público V09 em navegador real, com projeto e respostas de modelo sintéticos, sem dados do operador. As capturas não medem a velocidade de inferência.*

## Captura e análise de uma aba autorizada

Abra o Inspector em **Navegador**, indique uma URL HTTP local e marque a autorização antes de abrir a aba isolada. A ferramenta pode reutilizar essa aba e guardar a captura como artefato da sessão. Com um modelo ativo que anuncia visão, o artefato e a análise reaparecem ao recarregar. O desktop nativo do Windows não é capturado por esse fluxo.

| Artefato e análise após recarregar | Aba autorizada no Inspector |
|---|---|
| ![Artefato de imagem e análise visual restaurados](docs/images/v09/02-captura-e-analise.png) | ![Inspector com a prévia da página local autorizada](docs/images/v09/03-navegador-autorizado.png) |

## Contexto, modelos e execução

Selecione provedor → modelo → Thinking. O indicador mostra a janela anunciada, estimativa da próxima chamada, percentual e reserva de saída quando conhecida. Capacidade desconhecida aparece como N/D. O Inspector apresenta eventos, filtros, arquivos, Git, agentes e contexto, permitindo acompanhar o que ocorre durante a execução.

| Context Inspector | Janela de contexto |
|---|---|
| ![Context Inspector](docs/images/04-context-inspector.png) | ![Janela de contexto](docs/images/03-janela-contexto.png) |

## Recursos

| Área | Função |
|---|---|
| Agentes | Perfis, delegação e supervisão, conforme permissões |
| Prompt Studio | Instruções e versões |
| Skill Studio | Competências reutilizáveis e revisão |
| Memória / Evolution | Escopos e propostas de aprendizado revisáveis |
| Projetos | Organização de sessões e pastas autorizadas |
| Inspector | Eventos, arquivos, editor, alterações e contexto |
| Configuração | Manual, descoberta autorizada e assistida |
| Integrações | MCP e ferramentas locais conforme configuração |
| Optimization Engine | Contexto seletivo, deduplicação, prefixos estáveis, Skills sob demanda, cache de catálogo e telemetria observada |

<details>
<summary>Galeria histórica V08 — 16 capturas</summary>

### Interface inicial
![Interface inicial](docs/images/02-interface.png)
### Configuração inicial
![Assistente de configuração](docs/images/01-configuracao-inicial.png)
### Pesquisa universal
![Pesquisa Ctrl+K](docs/images/06-pesquisa.png)
### Prompt Studio
![Prompt Studio](docs/images/07-prompts.png)
### Skill Studio
![Skill Studio](docs/images/08-skills.png)
### Agentes
![Agent Studio](docs/images/09-agentes.png)
### Memória
![Memória](docs/images/10-memoria.png)
### Evolution
![Evolution](docs/images/11-evolution.png)
### Integrações
![Integrações MCP](docs/images/12-integracoes.png)
### Projetos
![Projetos](docs/images/13-projetos.png)
### Configurações
![Configurações](docs/images/14-configuracoes.png)
### Explorador e editor
![Arquivos](docs/images/15-editor-arquivos.png)
### Tema claro
![Tema claro](docs/images/16-tema-claro.png)
### Execução e contexto
![Execução](docs/images/05-inspector-execucao.png)
![Janela](docs/images/03-janela-contexto.png)
![Inspector](docs/images/04-context-inspector.png)

</details>

## Instalação

Requisitos: Node.js 24.x, npm 11+, Git. A edição de desenvolvimento foi testada no Windows. Não é necessário compilar Rust.

```bash
git clone https://github.com/gamekena508-afk/Kutter-dev.git
cd Kutter-dev
npm ci --ignore-scripts
npm run web
```

Abra **http://127.0.0.1:1421/** diretamente, sem login manual ou token na URL. No Windows, o atalho `ABRIR-KUTTER.cmd` também abre a aplicação. Uma instância pronta na mesma porta é reutilizada. Use Ctrl+C no terminal para encerrar. Build estático: `npm run web:production`.

A edição pública conserva a porta 1421 e um diretório de dados independente, para coexistir com outras instalações.

## Configure os modelos

O catálogo inicial é vazio: nenhuma conta, chave ou configuração pessoal é distribuída. A inferência atual usa um router local compatível com `/v1/models` e `/v1/chat/completions`. Por padrão, o endpoint é 127.0.0.1:20127; se você usa a edição pública [NineRouter](https://github.com/gamekena508-afk/NineRouter), configure `KUTTER_NONI_URL=http://127.0.0.1:20129` antes de iniciar. A variável `KUTTER_CATALOG_PATH` permite um catálogo próprio externo ao repositório.

Modelos descobertos são candidatos, não homologações. Thinking, visão, janela e custo dependem do modelo e da conta. Franquias gratuitas são limitadas. A configuração/teste de APIs externas existe; inferência direta por esses cadastros ainda está em desenvolvimento.

Consulte [configuração manual](docs/CONFIGURACAO.md), [configuração assistida](docs/CONFIGURACAO-ASSISTIDA.md) e [guia para agentes](AGENTS.md).

## Otimização de contexto

O montador seleciona histórico e memória relevantes, elimina módulos exatamente duplicados, carrega Skills sob demanda e estabiliza o prefixo. A telemetria registra métricas de cache quando o provedor as informa. O inventário de contexto é distinto da estimativa efetiva da chamada; os limites internos do harness e a reserva de saída podem restringir o payload. Não há promessa de economia universal ou de acesso à janela integral.

[Relatório técnico](docs/V07/OTIMIZACAO-V07.md) · [Arquitetura](docs/ARQUITETURA.md)

## Segurança e contribuição

Os dados ficam fora do repositório, em KutterDev no diretório de dados do usuário; `KUTTER_DATA_DIR` permite isolar instalações. A sessão técnica local é automática e mantém proteções de Host/Origin, CSRF e permissões. Não exponha o servidor à rede ou internet. O sistema não é um sandbox completo.

```bash
npm run verify
node scripts/verify-public-visual-demo.mjs
node scripts/web-v06-security-e2e.mjs
```

Abra issues ou pull requests com evidências reproduzíveis. Não publique segredos, sessões, logs ou configurações reais. Consulte [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md) e [procedimento de publicação](docs/PUBLICACAO.md).

## Licença e créditos

MIT. Kutter integra opcionalmente o projeto open source [OpenCode](https://github.com/anomalyco/opencode), sem distribuir seu binário. Consulte [LICENSE](LICENSE) e [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

**Status:** edição de desenvolvimento ativa, não LTS. Os testes automatizados e as capturas com fixtures não homologam todos os modelos remotos, a autonomia completa ou todas as plataformas.
