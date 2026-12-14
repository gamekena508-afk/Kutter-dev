# Kutter-dev — Open Intelligence Harness

**Sua inteligência. Seus projetos. Suas regras.**

Kutter é um harness experimental de inteligência artificial com interface web local, configuração personalizável, sessões, projetos, agentes, prompts, Skills, memória e Inspector. O código original do Kutter está sob licença MIT.

## Interface

![Interface web do Kutter V07 com Inspector e seleção de modelos](docs/screenshots/interface.png)

Capturas reais da edição pública, executada em ambiente isolado com perfil e provedor de teste. Nenhum dado pessoal ou inferência externa foi utilizado.

<details>
<summary>Mais capturas da interface</summary>

### Configuração inicial

![Assistente de configuração](docs/screenshots/onboarding.png)

### Pesquisa universal

![Paleta de comandos](docs/screenshots/pesquisa.png)

### Gerenciamento de agentes

![Perfis de agentes](docs/screenshots/agentes.png)

### Configurações

![Configurações de perfil](docs/screenshots/configuracoes.png)

</details>

## Instalação

Requisitos: Node.js 24.x, npm 11+, Git. A edição de desenvolvimento foi testada no Windows. Não é necessário compilar Rust nem instalar um executável nativo.

```bash
git clone https://github.com/gamekena508-afk/Kutter-dev.git
cd Kutter-dev
npm ci --ignore-scripts
npm run web
```

No Windows, também pode usar `ABRIR-KUTTER.cmd`. O lançador abre o navegador com autenticação local em `http://127.0.0.1:1421`. Use Ctrl+C no terminal para encerrar. Para servir o build estático: `npm run web:production`.

## Configure seu ambiente

Na primeira inicialização, escolha configuração manual, descoberta autorizada ou configuração assistida. Cadastre seu perfil, projetos, provedores e modelos. O catálogo inicial é vazio: nenhuma conta, chave ou modelo pessoal é distribuído.

**Limitação atual:** o transporte de inferência utiliza um router local compatível com `/v1/models` e `/v1/chat/completions` (por padrão Noni, porta 20127). Sem router, a interface e os recursos locais funcionam; as inferências ficam indisponíveis. O cadastro/teste de APIs externas e Ollama existe, mas a inferência direta por esses cadastros ainda não está integrada. Modelos descobertos não equivalem a modelos homologados.

Defina `KUTTER_NONI_URL` para outro endpoint HTTP loopback compatível. Opcionalmente, `KUTTER_CATALOG_PATH` aponta para um catálogo de metadados mantido fora do repositório. Não inclua credenciais no catálogo.

### Configuração por outra IA

Abra este repositório com seu agente favorito e peça:

> Configure o Kutter para mim. Leia AGENTS.md e a documentação. Pergunte meu nome, quais serviços de IA autorizo verificar e quais projetos desejo cadastrar. Proponha modelos e configurações, solicite minha aprovação e teste as conexões usando o sistema oficial de configuração.

Consulte [configuração manual](docs/CONFIGURACAO.md), [configuração assistida](docs/CONFIGURACAO-ASSISTIDA.md) e [guia para agentes](AGENTS.md).

## Recursos

- Interface web local com três colunas, sessões persistentes e Inspector.
- Perfil, projetos, provedores e planos personalizáveis.
- Prompts, Skills, memória e agentes com versionamento e escopos.
- Anexos, editor, busca universal e integrações locais.
- Optimization Engine: contexto seletivo, prefixos estáveis, deduplicação, Skills sob demanda, cache de catálogo e telemetria de cache de provedor quando informada.

A otimização universal reduz o contexto transmitido; não elimina necessariamente o reenvio do prompt. Cache nativo por rota, compactação semântica e execução autônoma completa continuam em desenvolvimento. Consulte [relatório técnico](docs/V07/OTIMIZACAO-V07.md).

## Dados e segurança

Os dados do usuário ficam fora do repositório, em `%LOCALAPPDATA%/KutterDev` no Windows ou `~/.local/share/KutterDev` no Linux/macOS. É possível definir `KUTTER_DATA_DIR`. A aplicação usa loopback, token de inicialização e autenticação local. Não exponha o servidor à internet. Não trate as permissões atuais como um sandbox completamente homologado.

```bash
npm run verify
npm run web:build
node scripts/verify-optimization-v07-e2e.mjs
```

Testes integrados de modelo usam fixtures locais, salvo scripts explicitamente marcados para inferência real. Veja [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [arquitetura](docs/ARQUITETURA.md) e [CHANGELOG.md](CHANGELOG.md).

## Créditos e origem

O Kutter é baseado em ideias e na integração opcional com o projeto open source [OpenCode](https://github.com/anomalyco/opencode), com interface e funcionalidades próprias. Agradecemos aos autores e colaboradores do OpenCode. OpenCode não é distribuído como binário neste repositório. Consulte [LICENSE](LICENSE) e [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

**Status:** edição pública de desenvolvimento, não uma versão LTS ou produto final homologado.
