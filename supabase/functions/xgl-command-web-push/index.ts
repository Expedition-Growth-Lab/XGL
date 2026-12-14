import webpush from 'npm:web-push@3.6.7';

type Delivery = {
  alert_id: string;
  subscription_id: string;
  claim_id: string;
  endpoint: string;
  p256dh: string;
  auth_secret: string;
};
type Outcome = 'sent' | 'retry' | 'invalid' | 'failed';

function env(name: string) {
  const value = Deno.env.get(name);
  if (!value) throw new Error('Web Push configuration is incomplete');
  return value;
}

async function authorize(request: Request) {
  const expected = Deno.env.get('COMMAND_WEB_DISPATCH_SECRET');
  const supplied = request.headers.get('x-command-dispatch-secret');
  if (!expected || expected.length < 32 || !supplied) return false;
  const digest = async (value: string) => new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  );
  const [a, b] = await Promise.all([digest(expected), digest(supplied)]);
  return a.reduce((mismatch, byte, i) => mismatch | (byte ^ b[i]), 0) === 0;
}

async function rpc<T>(method: string, body: object = {}): Promise<T> {
  const key = env('SUPABASE_SERVICE_ROLE_KEY');
  const response = await fetch(env('SUPABASE_URL') + '/rest/v1/rpc/' + method, {
    method: 'POST',
    headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('Command Central database call failed');
  const content = await response.text();
  return content ? JSON.parse(content) as T : undefined as T;
}

function isPushEndpoint(endpoint: string) {
  try {
    const url = new URL(endpoint);
    const host = url.hostname;
    return url.protocol === 'https:' && !url.port && !url.username && !url.password
      && (host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com'
        || host === 'push.apple.com' || host.endsWith('.push.apple.com'));
  } catch {
    return false;
  }
}

async function deliver(record: Delivery, vapidDetails: { subject: string; publicKey: string; privateKey: string }): Promise<Outcome> {
  if (!isPushEndpoint(record.endpoint)) return 'invalid';
  let outgoing;
  try {
    outgoing = webpush.generateRequestDetails({
      endpoint: record.endpoint, keys: { p256dh: record.p256dh, auth: record.auth_secret }
    }, JSON.stringify({ alertId: record.alert_id }), { vapidDetails, TTL: 3600, urgency: 'normal' });
  } catch {
    return 'failed';
  }
  try {
    const response = await fetch(outgoing.endpoint, {
      method: 'POST',
      headers: outgoing.headers,
      body: outgoing.body ? Uint8Array.from(outgoing.body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });
    await response.body?.cancel();
    if (response.ok) return 'sent';
    if (response.status === 404 || response.status === 410) return 'invalid';
    if (response.status === 429 || response.status >= 500) return 'retry';
    return 'failed';
  } catch {
    return 'retry';
  }
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  if (!await authorize(request)) return new Response(null, { status: 401 });
  try {
    const vapidDetails = {
      subject: env('XGL_WEB_VAPID_SUBJECT'),
      publicKey: env('XGL_WEB_VAPID_PUBLIC_KEY'),
      privateKey: env('XGL_WEB_VAPID_PRIVATE_KEY')
    };
    webpush.setVapidDetails(vapidDetails.subject, vapidDetails.publicKey, vapidDetails.privateKey);
    const records = await rpc<Delivery[]>('xgl_command_web_claim');
    for (let i = 0; i < records.length; i += 5) {
      await Promise.all(records.slice(i, i + 5).map(async (record) => {
        const result = await deliver(record, vapidDetails);
        await rpc('xgl_command_web_finish', {
          target_alert: record.alert_id, target_subscription: record.subscription_id,
          claim_id: record.claim_id, result
        });
      }));
    }
    return Response.json({ processed: records.length });
  } catch {
    return Response.json({ error: 'Web Push dispatch unavailable' }, { status: 503 });
  }
});
