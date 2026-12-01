self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  const notices = await self.registration.getNotifications?.().catch(() => []) ?? [];
  for (const notice of notices) notice.close();
  try {
    const subscription = await self.registration.pushManager?.getSubscription();
    await subscription?.unsubscribe();
  } catch {
    // Unregistration also releases the subscription in the browser.
  }
  await self.registration.unregister();
})()));
