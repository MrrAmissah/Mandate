const $ = selector => document.querySelector(selector);
const dialog = $('dialog'), form = $('form'), notice = $('#notice');
const labels = { enroll:'Enroll operator', revoke:'Revoke access', suspend:'Suspend tenant' };
let token, pending;
function add(parent, tag, text = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  parent.append(element);
  return element;
}
function clear() {
  token = pending = null;
  dialog.close();
  for (const id of ['#operators','#history','#identity','#environment']) $(id).replaceChildren();
}
function actionButton(row, action, target, text) {
  const button = add(row,'button',labels[action]);
  button.className = action === 'enroll' ? 'primary' : 'danger';
  button.onclick = () => {
    pending = { action, target };
    form.reset();
    $('#title').textContent = labels[action];
    $('#explanation').textContent = text;
    $('#confirmLabel').textContent = 'Type ' + target + ' to confirm';
    $('#submit').className = button.className;
    dialog.showModal();
  };
}
async function load() {
  clear();
  notice.textContent = 'Checking access…';
  $('#refresh').disabled = true;
  try {
    const response = await fetch('/operators',{ cache:'no-store',redirect:'error' });
    if (!response.ok) throw Error();
    const state = await response.json();
    token = state.token;
    $('#identity').textContent = state.role + ' · ' + state.credentialId;
    $('#environment').textContent = state.environment.toUpperCase();
    $('#environment').className = state.environment;
    notice.textContent = state.tenant.name + ' · ' + state.tenantId + ' · ' + state.tenant.status;
    if (state.role === 'emergency') {
      const row = add($('#operators'),'article');
      add(row,'h3','Emergency suspension');
      add(row,'small','Affects live and test access');
      actionButton(row,'suspend',state.tenantId,'Blocks new authenticated API requests in both environments. In-flight work, workers and external tools can continue. Recovery requires a separate operator.');
    } else {
      if (!state.operators.length) notice.textContent += ' · No operators registered';
      for (const operator of state.operators) {
        const row = add($('#operators'),'article'), info = add(row,'div');
        add(info,'h3',operator.name);
        add(info,'span',operator.id);
        if (operator.approverId) add(info,'span',operator.approverId);
        const status = add(row,'div',operator.role + ' · ' + operator.state);
        if (operator.lastUsed) add(status,'small',new Date(operator.lastUsed).toLocaleString());
        if (operator.state === 'ACTIVE') actionButton(row,'revoke',operator.id,'Permanently revoke the credential and disable the identity for ' + operator.name + '.');
        if (operator.state === 'UNENROLLED') actionButton(row,'enroll',operator.id,'Grant ' + operator.name + ' the registered ' + operator.role + ' role in ' + state.tenantId + '.');
      }
    }
    add($('#history'),'h2','Recent access changes');
    const list = add($('#history'),'section');
    if (!state.history.length) add(list,'article','No changes recorded');
    for (const entry of state.history) {
      const row = add(list,'article');
      add(row,'strong',entry.type + ' · ' + entry.object_id);
      add(row,'span',entry.actor_id);
      add(row,'small',new Date(entry.created_at).toLocaleString());
    }
  } catch {
    clear();
    notice.textContent = 'Access unavailable. Check the tenant, certificate and operator status.';
  } finally { $('#refresh').disabled = false; }
}
form.onsubmit = async event => {
  event.preventDefault();
  const reason = $('#reason').value.trim();
  if (!token || !pending || reason.length < 5 || $('#confirmation').value !== pending.target) {
    $('#explanation').textContent = 'Enter a reason of at least five characters and the exact identifier.';
    return;
  }
  const ticket = token, body = JSON.stringify({ ...pending, reason });
  clear();
  $('#refresh').disabled = true;
  notice.textContent = 'Recording change…';
  try {
    const response = await fetch('/control',{ method:'POST',redirect:'error',body,
      headers:{ 'content-type':'application/json','x-review-token':ticket } });
    if (!response.ok) throw Error();
    const result = await response.json();
    notice.textContent = labels[result.action] + ' completed for ' + result.target + '. Audit event ' + result.eventId + '. Refresh to check access.';
  } catch {
    notice.textContent = 'Change unconfirmed. Check access and audit history before retrying.';
  } finally { $('#refresh').disabled = false; }
};
$('#close').onclick = () => dialog.close();
$('#refresh').onclick = load;
window.onpageshow = load;
