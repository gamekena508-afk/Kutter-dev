# Política de Segurança — Kutter

- **Local First:** o servidor web local escuta apenas em `127.0.0.1` com autenticação por token de boot, cookie `HttpOnly` e cabeçalho `x-kutter-session`.
- **Sem shell arbitrário:** ferramentas de projeto são restritas a operações auditadas dentro das raízes explicitamente autorizadas.
- **Segredos isolados:** chaves de API ficam exclusivamente em `<KUTTER_DATA_DIR>/secrets.local.json` (permissão `0600`) e são bloqueadas na gravação da configuração central e na exportação.
- **Sem deleção silenciosa:** rollback de artefatos e backups do editor arquivam arquivos em `.kutter-quarantine` sem apagá-los definitivamente.
- **Transparência:** o Inspector exibe apenas evidências reais capturadas pelo runtime local e mascara padrões de credenciais na exibição e exportação.

Para detalhes técnicos adicionais, consulte `docs/SECURITY.md`.
