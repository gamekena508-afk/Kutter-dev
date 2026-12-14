# Contribuindo com o Kutter

Obrigado pelo interesse em contribuir com o **Kutter — Open Intelligence Harness** (MIT).

## Fluxo recomendado
1. Verifique o ambiente: Node.js 24+ e npm 11+.
2. Instale dependências com `npm ci --ignore-scripts`.
3. Rode a suíte completa de verificação antes e depois de qualquer mudança:
   ```bash
   npm run verify
   npm run web:build
   ```
4. Respeite a separação entre código público e dados privados: nunca inclua chaves de API, conversas, memórias ou caminhos locais pessoais em commits ou pull requests.
5. Mantenha cada área da interface com responsabilidade única (evite duplicar menus, editores ou configurações).
6. Toda funcionalidade nova deve incluir testes automatizados e documentação atualizada.
