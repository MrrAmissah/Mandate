const $ = selector => document.querySelector(selector);
const sections = {
  overview: ['Overview', 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z'],
  approvals: ['Approvals', 'M4 12l5 5L20 6 M4 20h16'],
  mandates: ['Mandates', 'M5 3h10l4 4v14H5z M14 3v5h5 M9 12h6 M9 16h4'],
  decisions: ['Decisions', 'M4 5h5l6 14h5 M4 19h5l6-14h5 M17 2l3 3-3 3 M17 16l3 3-3 3'],
  receipts: ['Receipts', 'M5 3h14v18l-3-2-4 2-4-2-3 2z M9 8h6 M9 12h5'],
  events: ['Audit trail', 'M4 12h4l3-8 3 16 3-8h4']
};
const dialog = $('dialog'), detail = $('#detail'), content = $('#content');
let revision, state, busy = false;
function add(parent, tag, text = '', style = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = style;
  parent.append(element);
  return element;
}
function icon(parent, key) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', width: 19, height: 19,
    'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', stroke: 'currentColor', 'aria-hidden': true })) {
    svg.setAttribute(name, value);
  }
  path.setAttribute('d', sections[key][1]);
  svg.append(path);
  parent.append(svg);
}
function button(parent, label, click, style) {
  const b = add(parent, 'button', label, style);
  b.type = 'button';
  b.onclick = click;
  return b;
}
function format(date) {
  return date ? new Date(date).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'No deadline';
}
const label = text => text.toLowerCase().replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
function status(key, row) {
  if (key === 'mandates' && row.status === 'ACTIVE') {
    if (row.validUntil && Date.parse(row.validUntil) <= Date.now()) return 'EXPIRED';
    if (row.maxUses !== null && row.uses >= row.maxUses) return 'LIMIT_REACHED';
  }
  return row.outcome ?? row.executionStatus ?? row.status ?? row.actorType;
}
function show(key, row) {
  const box = add(key, 'div', '', 'row');
  const [kind, r] = row;
  const primary = add(box, 'div');
  add(primary, 'strong', r.summary ?? r.purpose ?? r.type ?? r.action);
  add(primary, 'span', r.resource ?? r.resources?.join(', ') ?? r.objectId);
  const secondary = add(box, 'div');
  add(secondary, 'span', r.agentId ?? r.actorId);
  const time = add(secondary, 'time', format(r.expiresAt ?? r.evaluatedAt ?? r.issuedAt ?? r.createdAt));
  if (kind === 'approvals') time.textContent = 'Due ' + time.textContent;
  const current = status(kind, r);
  const type = ['ALLOW','ACTIVE','SUCCEEDED'].includes(current) ? 'good'
    : ['DENY','REVOKED','FAILED'].includes(current) ? 'bad' : current === 'PENDING' ? 'waiting' : '';
  add(box, 'span', kind === 'approvals' ? (r.approvalsReceived ?? 0) + ' of ' + (r.requiredApprovals ?? 1) + ' approved'
    : label(current), 'pill ' + type);
  button(box, kind === 'approvals' ? 'Review' : 'Inspect', () => inspect(kind, r));
}
function list(key, records, title, more = false) {
  const section = add(content, 'section');
  const top = add(section, 'div', '', 'section');
  add(top, 'h2', title);
  if (more) add(top, 'a', 'View all →').href = '#' + key;
  if (!records.length) add(section, 'p', 'No matching records.', 'empty');
  for (const record of records) show(section, [key, record]);
}
function render() {
  if (!state) return;
  const hash = location.hash.slice(1);
  const section = Object.hasOwn(sections, hash) ? hash : 'overview';
  document.title = sections[section][0] + ' · Mandate Console';
  $('h1').textContent = $('#crumb').textContent = sections[section][0];
  $('nav').replaceChildren();
  for (const [key, [name]] of Object.entries(sections)) {
    const link = add($('nav'), 'a');
    link.href = '#' + key;
    icon(link, key);
    link.append(name);
    if (key === 'approvals') add(link, 'small', state.approvals.length);
    if (key === section) link.setAttribute('aria-current', 'page');
  }
  content.replaceChildren();
  if (section === 'overview') {
    const cards = add(content, 'div', '', 'cards');
    for (const [key, title, number] of [
      ['mandates','Active mandates',state.mandates.filter(r => status('mandates', r) === 'ACTIVE').length],
      ['approvals','Awaiting review',state.approvals.length],
      ['decisions','Decisions',state.decisions.length],
      ['receipts','Signed receipts',state.receipts.length]
    ]) {
      const card = add(cards, 'a', '', 'card');
      card.href = '#' + key;
      icon(add(card, 'div', title, 'topline'), key);
      add(card, 'strong', number);
    }
    list('approvals', state.approvals.slice(0, 3), 'Review queue', true);
    list('decisions', state.decisions.slice(0, 5), 'Recent decisions', true);
    return;
  }
  const controls = add(content, 'div', '', 'controls');
  const search = add(controls, 'input');
  search.type = 'search';
  search.placeholder = 'Search ' + sections[section][0].toLowerCase();
  search.setAttribute('aria-label', search.placeholder);
  const filter = add(controls, 'select');
  filter.setAttribute('aria-label', 'Filter records');
  add(filter, 'option', 'All records').value = '';
  const rows = state[section];
  for (const value of new Set(rows.map(r => status(section, r)))) add(filter,'option',label(value)).value = value;
  function update() {
    content.querySelector('section')?.remove();
    const visible = rows.filter(r => (!filter.value || filter.value === status(section, r)) &&
      JSON.stringify(r).toLowerCase().includes(search.value.trim().toLowerCase()));
    list(section, visible, visible.length + (visible.length === 1 ? ' record' : ' records'));
  }
  search.oninput = filter.onchange = update;
  update();
}
function open(title) {
  detail.replaceChildren();
  $('#dialog-title').textContent = title;
  $('#problem').textContent = '';
  if (!dialog.open) dialog.showModal();
}
function field(parent, name, title, maxLength = 140) {
  const input = add(add(parent, 'label', title), 'input');
  input.name = name;
  input.maxLength = maxLength;
  input.required = true;
  input.pattern = '.*\\S.*';
  return input;
}
function inspect(key, record) {
  open(key === 'approvals' ? 'Review request' : sections[key][0] + ' · Details');
  const dl = add(detail, 'dl');
  for (const [title, value] of Object.entries({
    Summary: record.summary ?? record.purpose, Agent: record.agentId, Action: record.action,
    Resource: record.resource, Reviewer: record.approver?.displayName,
    Deadline: record.expiresAt && format(record.expiresAt), Reason: record.reason
  })) if (value) { add(dl, 'dt', title); add(dl, 'dd', value); }
  if (key === 'approvals') {
    add(detail, 'strong', 'Reviewed context');
    add(detail, 'pre', JSON.stringify(record.context, null, 2));
    add(detail, 'p', (record.approvalsReceived ?? 0) + ' of ' + (record.requiredApprovals ?? 1) + ' approvals recorded. Voting never runs the tool.');
  }
  const raw = add(detail, 'details');
  raw.open = !['approvals','mandates'].includes(key);
  add(raw, 'summary', 'Full record');
  add(raw, 'pre', JSON.stringify(record, null, 2));
  if (key === 'receipts') button(add(detail,'div','','actions'), 'Verify signature',
    () => request({ type: 'verify', id: record.id }), 'black');
  if (key === 'approvals' || (key === 'mandates' && record.status === 'ACTIVE')) {
    const reason = field(detail, 'reason', 'Reason for your decision', 300);
    const actions = add(detail,'div','','actions');
    function decide(type) {
      if (reason.reportValidity()) request({ type, id: record.id, reason: reason.value.trim() });
    }
    if (key === 'approvals') {
      button(actions, 'Reject', () => decide('reject'), 'danger');
      button(actions, 'Approve', () => decide('approve'), 'black');
    } else button(actions, 'Revoke mandate', () => decide('revoke'), 'danger');
  }
}
function create() {
  open('New mandate');
  add(detail,'p','Grant one exact action on one resource in the sandbox. Wildcards are disabled.');
  const form = add(detail, 'form');
  for (const [name, title, example, size] of [
    ['agentId','Agent ID','agent_reports',80],['purpose','Purpose','Read the weekly report',140],
    ['action','Action','report.read',80],['resource','Resource','report:weekly',180]
  ]) field(form, name, title, size).placeholder = example;
  const limit = field(form, 'maxUses', 'Maximum uses');
  Object.assign(limit, { type:'number', min:1, max:10000, value:1 });
  const review = add(add(form, 'label'), 'input');
  review.type = 'checkbox';
  review.checked = true;
  review.after('Require human approval');
  add(add(form,'div','','actions'), 'button', 'Create mandate', 'black');
  form.onsubmit = e => {
    e.preventDefault();
    request({ type:'create', ...Object.fromEntries(new FormData(form)), maxUses:limit.valueAsNumber, review:review.checked });
  };
}
async function request(command) {
  if (busy) return;
  busy = true;
  document.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    const response = await fetch(command ? '/commands' : '/state', command ? {
      method:'POST', headers:{ 'content-type':'application/json', 'x-console-revision':revision },
      body:JSON.stringify(command)
    } : {});
    const data = await response.json();
    if (!response.ok) throw new Error(data.code);
    revision = data.revision;
    state = data.state;
    dialog.close();
    if (command?.type === 'create') location.hash = 'mandates';
    render();
    const messages = {
      approve: 'Vote recorded. Current status is ' + data.result?.status + '.',
      reject: 'Request rejected.', revoke: 'Mandate revoked.', create: 'Mandate created.',
      reset: 'Sample data restored.', verify: data.result?.valid ? 'Receipt signature verified.' : 'Signature verification failed.'
    };
    $('#notice').textContent = command ? messages[command.type] : '';
  } catch (error) {
    const code = /^[A-Z_]+$/.test(error.message) ? label(error.message) : 'Request failed';
    $(dialog.open ? '#problem' : '#notice').textContent = code + '. Refresh before trying again.';
  } finally {
    busy = false;
    document.querySelectorAll('button').forEach(b => { b.disabled = false; });
  }
}
$('#new').onclick = create;
$('#refresh').onclick = () => request();
$('#close').onclick = () => dialog.close();
$('#reset').onclick = () => {
  open('Reset workspace?');
  add(detail, 'p', 'This clears your local changes and regenerates the sample records in every open tab.');
  button(add(detail,'div','','actions'), 'Reset sample data', () => request({ type:'reset' }), 'danger');
};
window.onhashchange = () => { dialog.close(); render(); };
request();
