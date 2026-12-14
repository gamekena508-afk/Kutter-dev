import { createServer } from 'node:http';

const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Fixture local do Kutter</title></head><body>
<main><h1>Lista de tarefas</h1>
<a href="/?view=help" target="_blank" rel="noopener" id="open-help">Abrir ajuda local em nova aba</a>
<form id="new-task"><label for="task-title">Nova tarefa</label><input id="task-title" name="title" maxlength="80" required>
<button type="submit">Adicionar</button><p id="form-error" role="alert" hidden></p></form>
<label for="search">Buscar</label><input id="search" type="search">
<ul id="tasks" aria-label="Tarefas"></ul><p id="empty" hidden>Nenhuma tarefa</p></main>
<script nonce="fixture-nonce">
(() => {
  const form = document.querySelector('#new-task');
  const input = document.querySelector('#task-title');
  const list = document.querySelector('#tasks');
  const search = document.querySelector('#search');
  const error = document.querySelector('#form-error');
  const empty = document.querySelector('#empty');
  let nextId = Number(localStorage.getItem('fixture-next-id') || '1');
  let tasks = JSON.parse(localStorage.getItem('fixture-tasks') || '[]');
  const render = () => {
    localStorage.setItem('fixture-next-id', String(nextId));
    localStorage.setItem('fixture-tasks', JSON.stringify(tasks));
    const term = search.value.trim().toLocaleLowerCase();
    list.replaceChildren();
    const visible = tasks.filter(task => task.title.toLocaleLowerCase().includes(term));
    for (const task of visible) {
      const row = document.createElement('li'); row.dataset.taskId = String(task.id);
      const title = document.createElement('span'); title.textContent = task.title; title.dataset.role = 'title';
      if (task.done) title.style.textDecoration = 'line-through';
      const done = document.createElement('button'); done.type = 'button'; done.textContent = task.done ? 'Reabrir' : 'Concluir'; done.dataset.action = 'toggle';
      const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = 'Editar'; edit.dataset.action = 'edit';
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'Remover'; remove.dataset.action = 'remove';
      row.append(title, done, edit, remove); list.append(row);
    }
    empty.hidden = visible.length !== 0;
  };
  form.addEventListener('submit', event => {
    event.preventDefault(); const title = input.value.trim();
    if (!title) { error.textContent = 'Informe um título.'; error.hidden = false; input.focus(); return; }
    tasks.push({ id: nextId++, title, done: false }); error.hidden = true; input.value = ''; render();
  });
  search.addEventListener('input', render);
  list.addEventListener('click', event => {
    const button = event.target.closest('button[data-action]'); if (!button) return;
    const row = button.closest('li'); const task = tasks.find(item => item.id === Number(row.dataset.taskId));
    if (button.dataset.action === 'toggle') task.done = !task.done;
    if (button.dataset.action === 'remove') tasks = tasks.filter(item => item.id !== task.id);
    if (button.dataset.action === 'edit') {
      const editor = document.createElement('input'); editor.setAttribute('aria-label', 'Editar tarefa'); editor.value = task.title;
      const save = document.createElement('button'); save.type = 'button'; save.textContent = 'Salvar'; save.dataset.action = 'save';
      row.replaceChildren(editor, save); editor.focus(); return;
    }
    if (button.dataset.action === 'save') {
      const editor = row.querySelector('input'); const title = editor.value.trim();
      if (!title) { editor.setCustomValidity('Informe um título.'); editor.reportValidity(); return; }
      task.title = title;
    }
    render();
  });
  render();
  if (new URLSearchParams(location.search).get('view') === 'help') {
    const heading = document.createElement('h1'); heading.textContent = 'Ajuda local';
    document.querySelector('main').replaceChildren(heading);
  }
})();
</script></body></html>`;

export async function startBrowserFixture() {
  const server = createServer((request, response) => {
    const address = request.socket.remoteAddress;
    if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') {
      response.writeHead(403).end(); return;
    }
    if (request.method !== 'GET' || (request.url !== '/' && request.url !== '/?view=help')) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found'); return;
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; script-src 'nonce-fixture-nonce'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    }).end(html);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}
