const $ = selector => document.querySelector(selector);
const dialog = $('dialog'), form = $('form'), inbox = $('#inbox');
const notice = $('#notice');
let current, token;
function add(parent, tag, value = '') {
  const el = document.createElement(tag);
  el.textContent = value;
  parent.append(el);
  return el;
}
function inspect(item) {
  current = item;
  const details = $('#details');
  details.replaceChildren();
  const list = add(details, 'dl');
  for (const [name, value] of Object.entries({
    Reviewer: item.approver.displayName, Request: item.id, Summary: item.summary, Agent: item.agentId,
    Action: item.action, Resource: item.resource, Mandate: item.mandateId,
    Deadline: item.expiresAt ?? 'No deadline', Votes: (item.approvalsReceived ?? 0) + ' of ' + (item.requiredApprovals ?? 1)
  })) {
    add(list, 'dt', name);
    add(list, 'dd', value);
  }
  add(details, 'h3', 'Request context');
  add(details, 'pre', JSON.stringify(item.context ?? {}, null, 2));
  form.reset();
  form.hidden = !token || !item.actionable;
  dialog.showModal();
}
async function refresh() {
  inbox.replaceChildren();
  token = null;
  $('#refresh').disabled = true;
  notice.textContent = 'Checking your assignments…';
  try {
    const response = await fetch('/inbox', { cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw Error();
    const data = await response.json();
    token = data.token;
    $('#environment').textContent = data.environment.toUpperCase();
    $('#environment').className = data.environment;
    $('#identity').textContent = data.tenantId + ' / ' + data.credentialId;
    notice.textContent = (token ? '' : 'Read only · ') + (data.more ? 'First 50 actionable requests' :
      data.items.length ? 'Assigned to you' : 'No requests need your review.');
    for (const item of data.items) {
      const row = add(inbox, 'article');
      const info = add(row, 'div');
      add(info, 'h3', item.summary);
      add(info, 'span', item.action + ' · ' + item.resource);
      add(row, 'small', item.expiresAt ? 'Due ' + new Date(item.expiresAt).toLocaleString() : 'No deadline');
      add(row, 'button', token ? 'Review' : 'Inspect').onclick = () => inspect(item);
    }
  } catch {
    notice.textContent = 'Inbox unavailable. Check your certificate and access, then refresh.';
  } finally { $('#refresh').disabled = false; }
}
form.onsubmit = async event => {
  event.preventDefault();
  const reason = $('#reason').value.trim();
  if (!token || !event.submitter || !reason) return;
  const decision = event.submitter.value;
  const ticket = token;
  token = null;
  dialog.close();
  inbox.replaceChildren();
  $('#refresh').disabled = true;
  notice.textContent = 'Recording your decision…';
  try {
    const response = await fetch('/decision', {
      method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-review-token': ticket },
      body: JSON.stringify({ id: current.id, assignmentId: current.assignment.id, decision, reason })
    });
    if (!response.ok) throw Error();
    notice.textContent = 'Decision recorded. Request status is ' + (await response.json()).status + '. Refresh to continue.';
  } catch {
    notice.textContent = 'Decision unconfirmed. Refresh and check the record before trying again.';
  } finally { $('#refresh').disabled = false; }
};
$('#close').onclick = () => dialog.close();
$('#refresh').onclick = refresh;
window.onpageshow = refresh;
