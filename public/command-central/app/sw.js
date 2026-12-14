const appPath = '/command-central/app/';

self.addEventListener('push', (event) => {
  let alertId;
  try {
    const value = event.data?.json()?.alertId;
    if (typeof value === 'string' && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)) alertId = value;
  } catch {
    // A generic notification still opens the inbox.
  }
  event.waitUntil(self.registration.showNotification('XGL Command Central', {
    body: 'Open your staff inbox to review new activity.',
    icon: appPath + 'icon-192.png',
    tag: alertId,
    data: { alertId }
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(appPath, self.location.origin);
  const alertId = event.notification.data?.alertId;
  if (alertId) target.searchParams.set('alert', alertId);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((client) => {
      const url = new URL(client.url);
      return url.origin === target.origin && url.pathname.startsWith(appPath);
    });
    if (existing) {
      const navigated = await existing.navigate(target.href).catch(() => null);
      if (navigated) return navigated.focus();
    }
    return self.clients.openWindow(target.href);
  })());
});
