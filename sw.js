const CACHE = "far-trader-v84-shell";

self.addEventListener("install", event => {
self.skipWaiting();

event.waitUntil(
caches.open(CACHE).then(cache =>
cache.addAll([
"./",
"./index.html",
"./manifest.webmanifest"
])
)
);
});

self.addEventListener("activate", event => {
event.waitUntil((async () => {
const keys = await caches.keys();

await Promise.all(
  keys
    .filter(key => key !== CACHE)
    .map(key => caches.delete(key))
);

await self.clients.claim();

})());
});

self.addEventListener("fetch", event => {
const url = new URL(event.request.url);

if (
event.request.method !== "GET" ||
url.pathname.includes("/api/")
) {
return;
}

event.respondWith(
fetch(event.request).catch(async () => {
return await caches.match(event.request);
})
);
});

self.addEventListener("push", event => {
let data = {
title: "🚀 FAR Trader",
body: "سیگنال جدید دریافت شد.",
url: "./",
tag: "far-trader-signal"
};

if (event.data) {
try {
data = { ...data, ...event.data.json() };
} catch (_) {
data.body = event.data.text();
}
}

event.waitUntil(
self.registration.showNotification(data.title, {
body: data.body,
icon: "./icon-192.png",
badge: "./icon-192.png",
tag: data.tag,
renotify: true,
vibrate: [200, 100, 200],
data: {
url: data.url || "./"
}
})
);
});

self.addEventListener("notificationclick", event => {
event.notification.close();

event.waitUntil((async () => {
const targetUrl = new URL(
event.notification.data?.url || "./",
self.registration.scope
).href;

const windows = await self.clients.matchAll({
  type: "window",
  includeUncontrolled: true
});

for (const client of windows) {
  if (client.url.startsWith(self.registration.scope)) {
    await client.focus();

    if ("navigate" in client && client.url !== targetUrl) {
      await client.navigate(targetUrl);
    }

    return;
  }
}

await self.clients.openWindow(targetUrl);

})());
});
