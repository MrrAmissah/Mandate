const byId = id => document.getElementById(id);
function add(parent, tag, text, style = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = style;
  parent.append(element);
  return element;
}
function button(parent, label, command, primary = false) {
  add(parent, 'button', label, primary ? 'primary' : '').dataset.command = command;
}
function render({ phase, reviewers, votes, trace, csv, expiresAt }) {
  byId('phase').textContent = byId('phase').dataset.phase = phase;
  const actions = byId('actions');
  actions.replaceChildren();
  const hints = {
    READY: 'Select an action to start a fresh mandate.', DENY: 'Deletion blocked. No reservation was made.',
    REJECTED: 'The reviewer blocked this export.', APPROVED: 'Mandate will check the policy again before execution.',
    VERIFIED: 'CSV generated in memory. The signed receipt passed verification.',
    INVALID: 'Receipt verification failed.', STOPPED: 'Session stopped. Reset to try again.'
  };
  byId('message').textContent = hints[phase] ?? ('Deadline ' + new Date(expiresAt).toLocaleTimeString());
  if (phase === 'READY') {
    const row = add(actions, 'div', '', 'row');
    button(row, 'Request export', 'export', true);
    button(row, 'Try deletion', 'delete');
  }
  if (phase === 'PENDING') reviewers.forEach((name, i) => {
    const row = add(actions, 'div', '', 'row');
    add(row, 'strong', name);
    if (votes.includes(i)) add(row, 'span', 'Approved');
    else {
      button(row, 'Approve', 'approve-' + i, true);
      button(row, 'Reject', 'reject-' + i);
    }
  });
  if (phase === 'APPROVED') button(actions, 'Run export and verify receipt', 'execute', true);
  if (csv) add(actions, 'pre', csv);
  const list = byId('trace');
  list.replaceChildren();
  byId('count').textContent = trace.length + ' calls';
  if (!trace.length) add(list, 'p', 'Waiting for an action.');
  for (const { path, request, response } of trace.reverse()) {
    const item = add(list, 'details', '');
    add(item, 'summary', 'POST ' + path);
    add(item, 'pre', JSON.stringify({ request, response }, null, 2));
  }
}
let busy = false;
async function run(command) {
  if (busy) return;
  busy = true;
  document.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    const response = await (command ? fetch('/run/' + command, { method: 'POST', headers: { 'x-playground': '1' } }) : fetch('/state'));
    if (!response.ok) throw new Error();
    render(await response.json());
  } catch {
    byId('message').textContent = 'Request stopped. Reload to check the current state or reset the session.';
  } finally {
    busy = false;
    document.querySelectorAll('button').forEach(b => { b.disabled = false; });
  }
}
document.addEventListener('click', event => {
  if (event.target.dataset.command) run(event.target.dataset.command);
});
function navigate() {
  const reference = location.hash === '#reference';
  byId('run').hidden = reference;
  byId('reference').hidden = !reference;
  document.querySelectorAll('nav a').forEach(a => a.setAttribute('aria-current', String(a.hash === (reference ? '#reference' : '#run'))));
  scrollTo(0, 0);
}
window.addEventListener('hashchange', navigate);
navigate();
run();
async function reference() {
  const spec = await (await fetch('/openapi.yaml')).text();
  const routes = byId('routes');
  let path, operation;
  for (const line of spec.split('\n')) {
    if (/^  \/.*:$/.test(line)) path = line.trim().slice(0, -1);
    if (/^    (get|post|put|patch|delete):$/.test(line)) {
      operation = add(routes, 'details', '');
      add(operation, 'summary', line.trim().slice(0,-1).toUpperCase() + ' ' + path);
    }
    if (operation && line.startsWith('      summary: ')) {
      add(operation, 'p', line.slice(15));
      operation = undefined;
    }
  }
  byId('filter').oninput = event => {
    for (const item of routes.children) item.hidden = !item.textContent.toLowerCase().includes(event.target.value.trim().toLowerCase());
  };
}
reference().catch(() => { byId('routes').textContent = 'Unable to load the API contract.'; });
