import { createBrowserClient } from './supabase';

interface Alert {
  id: string;
  category: string;
  title: string;
  detail?: string;
  record_id?: string;
  created_at: string;
  read_at?: string;
}

interface Task {
  id: string;
  title: string;
  done: boolean;
}

const supabase = createBrowserClient();
const status = document.querySelector<HTMLParagraphElement>('#status')!;
const workspace = document.querySelector<HTMLDivElement>('#workspace')!;
const notice = document.querySelector<HTMLParagraphElement>('#notice')!;
const inbox = document.querySelector<HTMLUListElement>('#inbox')!;
const tasks = document.querySelector<HTMLUListElement>('#tasks')!;
const inboxStatus = document.querySelector<HTMLParagraphElement>('#inbox-status')!;
const taskStatus = document.querySelector<HTMLParagraphElement>('#task-status')!;
const refresh = document.querySelector<HTMLButtonElement>('#refresh')!;
const taskForm = document.querySelector<HTMLFormElement>('#task-form')!;
const taskTitle = document.querySelector<HTMLInputElement>('#task-title')!;
const signInForm = document.querySelector<HTMLFormElement>('#sign-in-form')!;
const signInStatus = document.querySelector<HTMLParagraphElement>('#sign-in-status')!;
const pushStatus = document.querySelector<HTMLParagraphElement>('#push-status')!;
const enablePush = document.querySelector<HTMLButtonElement>('#enable-push')!;
const testPush = document.querySelector<HTMLButtonElement>('#test-push')!;
const disablePush = document.querySelector<HTMLButtonElement>('#disable-push')!;
const activeAlert = new URLSearchParams(location.search).get('alert');
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short' });
let focusedAlert = false;
let pushRegistration: ServiceWorkerRegistration | undefined;
let subscription: PushSubscription | null = null;
let registered = false;
let webPublicKey: Uint8Array<ArrayBuffer> | undefined;

function showPushControls() {
  enablePush.hidden = registered || !webPublicKey;
  testPush.hidden = !registered;
  disablePush.hidden = !registered;
}

async function configurePush() {
  if (!('serviceWorker' in navigator)) return;
  await navigator.serviceWorker.register('/command-central/app/sw.js');

  if (!('PushManager' in window) || !('Notification' in window)) {
    pushStatus.textContent = 'Open the installed Home Screen app to enable notifications on iPhone.';
    return;
  }
  const { data, error } = await supabase.rpc('xgl_command_web_key');
  if (error || typeof data !== 'string') {
    pushStatus.textContent = 'Web Push is awaiting server setup.';
    return;
  }
  webPublicKey = Uint8Array.from(atob(data.replaceAll('-', '+').replaceAll('_', '/') + '='), (char) => char.charCodeAt(0));
  pushRegistration = await navigator.serviceWorker.ready;
  subscription = await pushRegistration.pushManager.getSubscription();
  if (subscription && Notification.permission === 'granted') {
    try {
      await registerPush(subscription);
    } catch {
      pushStatus.textContent = 'This browser’s subscription needs to be registered again.';
    }
  }
  showPushControls();
}

async function registerPush(target: PushSubscription) {
  const { endpoint, keys } = target.toJSON();
  const { error } = await supabase.rpc('xgl_command_web_subscribe', {
    push_endpoint: endpoint, push_key: keys?.p256dh, push_auth: keys?.auth
  });
  if (error) throw error;
  registered = true;
  pushStatus.textContent = 'Notifications are registered on this device.';
}

async function removePush() {
  if (subscription) {
    const { error } = await supabase.rpc('xgl_command_web_unsubscribe', {
      push_endpoint: subscription.endpoint
    });
    if (error) throw error;
    await subscription.unsubscribe();
    subscription = null;
  }
  registered = false;
  showPushControls();
}

enablePush.addEventListener('click', async () => {
  if (!pushRegistration || !webPublicKey) return;
  enablePush.disabled = true;
  try {
    // iOS requires this call to come directly from a user gesture.
    if (await Notification.requestPermission() !== 'granted') {
      pushStatus.textContent = 'Allow XGL Command notifications in your device settings.';
      return;
    }
    subscription ??= await pushRegistration.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: webPublicKey
    });
    await registerPush(subscription);
    showPushControls();
  } catch {
    pushStatus.textContent = 'Notifications could not be enabled. Try again.';
  } finally {
    enablePush.disabled = false;
  }
});

testPush.addEventListener('click', async () => {
  if (!subscription || !registered) return;
  testPush.disabled = true;
  try {
    const { error } = await supabase.rpc('xgl_command_web_test', { push_endpoint: subscription.endpoint });
    if (error) throw error;
    pushStatus.textContent = 'Test queued. Look for an XGL notification on this device.';
    await loadInbox();
  } catch {
    pushStatus.textContent = 'The test could not be queued. Wait one minute and try again.';
  } finally {
    testPush.disabled = false;
  }
});

disablePush.addEventListener('click', async () => {
  disablePush.disabled = true;
  try {
    await removePush();
    pushStatus.textContent = 'Notifications disabled on this device.';
  } catch {
    pushStatus.textContent = 'Notifications could not be disabled. Try again.';
  } finally {
    disablePush.disabled = false;
  }
});

function button(label: string, action: () => Promise<void>, feedback: HTMLElement) {
  const control = document.createElement('button');
  control.textContent = label;
  control.type = 'button';
  control.addEventListener('click', async () => {
    control.disabled = true;
    feedback.textContent = '';
    try {
      await action();
    } catch {
      feedback.textContent = 'The change could not be saved. Try again.';
    } finally {
      control.disabled = false;
    }
  });
  return control;
}

function renderAlert(alert: Alert) {
  const item = document.createElement('li');
  const title = document.createElement('strong');
  title.textContent = alert.title;
  item.append(title);
  const metadata = document.createElement('p');
  metadata.className = 'meta';
  metadata.textContent = dateFormat.format(new Date(alert.created_at));
  if (!alert.read_at) {
    const flag = document.createElement('span');
    flag.className = 'unread';
    flag.textContent = 'Unread · ';
    metadata.prepend(flag);
  }
  item.append(metadata);
  if (alert.detail) {
    const details = document.createElement('p');
    details.textContent = alert.detail;
    item.append(details);
  }
  const controls = document.createElement('div');
  controls.className = 'controls';
  const destination = alert.category === 'editorial' ? '/command-central/editorial'
    : alert.category === 'intake' && alert.record_id ? '/command-central/source-intake' : null;
  if (destination) {
    const link = document.createElement('a');
    link.href = destination;
    link.textContent = alert.category === 'editorial' ? 'Editorial Room' : 'Source Intake';
    controls.append(link);
  }
  if (!alert.read_at) controls.append(button('Mark as read', async () => {
    const { error } = await supabase.rpc('xgl_command_read', { target_id: alert.id });
    if (error) throw error;
    await loadInbox();
  }, notice));
  if (controls.childElementCount) item.append(controls);
  if (alert.id === activeAlert) {
    item.classList.add('selected');
    item.tabIndex = -1;
  }
  return item;
}

async function loadInbox() {
  const { data, error } = await supabase.rpc('xgl_command_inbox');
  inbox.replaceChildren();
  if (error) {
    inboxStatus.textContent = 'The inbox could not be loaded.';
    return;
  }
  const alerts: Alert[] = Array.isArray(data) ? data : [];
  inboxStatus.textContent = alerts.length ? '' : 'Your inbox is empty.';
  inbox.append(...alerts.map(renderAlert));
  if (activeAlert && !focusedAlert) {
    const item = inbox.querySelector<HTMLElement>('.selected');
    if (item) {
      focusedAlert = true;
      item.focus();
    } else if (alerts.length) {
      inboxStatus.textContent = 'This alert is outside the current inbox.';
    }
  }
}

async function loadTasks() {
  const { data, error } = await supabase.rpc('xgl_command_task_list');
  tasks.replaceChildren();
  if (error) {
    taskStatus.textContent = 'Tasks could not be loaded.';
    return;
  }
  const records: Task[] = Array.isArray(data) ? data : [];
  taskStatus.textContent = records.length ? '' : 'No tasks yet.';
  for (const record of records) {
    const item = document.createElement('li');
    item.className = 'task';
    const title = document.createElement('span');
    title.textContent = record.done ? 'Completed · ' + record.title : record.title;
    item.append(title, button(record.done ? 'Reopen' : 'Complete', async () => {
      const { error } = await supabase.rpc('xgl_command_task_finish', {
        target_id: record.id, completed: !record.done
      });
      if (error) throw error;
      await loadTasks();
    }, notice));
    tasks.append(item);
  }
}

async function loadWorkspace() {
  refresh.disabled = true;
  try {
    await Promise.all([loadInbox(), loadTasks()]);
  } finally {
    refresh.disabled = false;
  }
}

async function start() {
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (!user) {
    status.textContent = 'Sign in with your XGL staff account.';
    signInForm.hidden = false;
    return;
  }
  const { data: role, error } = await supabase.rpc('current_xgl_role');
  if (authError || error || !['owner', 'admin', 'editor'].includes(role)) {
    status.textContent = 'Sign in with an authorized XGL staff account to open this workspace.';
    const feedback = document.createElement('span');
    status.append(' ', button('Sign out', signOut, feedback), ' ', feedback);
    return;
  }
  status.hidden = true;
  signInForm.hidden = true;
  workspace.hidden = false;
  await Promise.all([
    loadWorkspace(),
    configurePush().catch(() => { pushStatus.textContent = 'Web Push is unavailable right now.'; })
  ]);
}

async function signOut() {
  await removePush();
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
  workspace.hidden = true;
  inbox.replaceChildren();
  tasks.replaceChildren();
  location.replace('/command-central/app/');
}

document.querySelector('#sign-out')!.addEventListener('click', () => {
  signOut().catch(() => { notice.textContent = 'Sign-out failed. Try again.'; });
});
refresh.addEventListener('click', () => {
  notice.textContent = '';
  loadWorkspace().catch(() => { notice.textContent = 'Refresh failed. Try again.'; });
});
taskForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const title = taskTitle.value.trim();
  if (!title) return;
  const submit = taskForm.querySelector<HTMLButtonElement>('button')!;
  submit.disabled = true;
  notice.textContent = '';
  try {
    const { error } = await supabase.rpc('xgl_command_task_add', { task_title: title });
    if (error) throw error;
    taskTitle.value = '';
    await loadTasks();
  } catch {
    notice.textContent = 'The task could not be added. Try again.';
  } finally {
    submit.disabled = false;
  }
});
signInForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const email = document.querySelector<HTMLInputElement>('#staff-email')!;
  const password = document.querySelector<HTMLInputElement>('#staff-password')!;
  const submit = signInForm.querySelector<HTMLButtonElement>('button')!;
  submit.disabled = true;
  signInStatus.textContent = '';
  try {
    const { error } = await supabase.auth.signInWithPassword({ email: email.value.trim(), password: password.value });
    if (error) throw error;
    password.value = '';
    signInForm.hidden = true;
    await start();
  } catch {
    signInForm.hidden = false;
    signInStatus.textContent = 'Sign-in failed. Check your credentials and try again.';
  } finally {
    submit.disabled = false;
  }
});
start().catch(() => {
  status.hidden = false;
  status.textContent = 'Command Central could not load. Reload to try again.';
});
