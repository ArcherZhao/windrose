const button = document.getElementById("retire");
const output = document.getElementById("retire-result");

if (navigator.serviceWorker) {
  button.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const workerUrl = new URL("/sw.js", location.origin).href;
      const registrations = await navigator.serviceWorker.getRegistrations();
      const owned = registrations.filter(registration => {
        const scope = new URL(registration.scope);
        return scope.origin === location.origin &&
          (scope.pathname === "/" || scope.pathname.startsWith("/pwa/notify/")) &&
          [registration.active, registration.installing, registration.waiting].some(worker =>
            worker?.scriptURL === workerUrl);
      });
      for (const registration of owned) {
        const notifications = await registration.getNotifications?.().catch(() => []) ?? [];
        for (const notification of notifications) notification.close();
        try {
          const subscription = await registration.pushManager?.getSubscription();
          await subscription?.unsubscribe();
        } catch {
          // The browser removes the subscription when its registration is removed.
        }
        await registration.unregister();
      }
      output.textContent = owned.length ? "已清理 Windrose 安装服务和通知。" : "当前入口无待清理的安装服务。";
    } catch {
      output.textContent = "清理未完成，请重试。";
      button.disabled = false;
    }
  };
} else {
  output.textContent = "当前浏览器无可清理的后台服务。";
}
