'use strict';

// Only DOM / Blob APIs run here. pageCapture and downloads stay in the worker.
navigator.serviceWorker.addEventListener('message', async event => {
  if (event.source?.scriptURL !== chrome.runtime.getURL('service-worker.js') ||
      event.data?.action !== 'read-mhtml-blob' || !event.ports?.[0]) return;
  const port = event.ports[0];
  let url;
  try {
    const blob = event.data.blob;
    if (!(blob instanceof Blob) || blob.size > 40 * 1024 * 1024) throw new Error('快照为空或超过 40 MB。');
    // A DOM-created URL holds the browser's file-backed Blob until reading ends.
    url = URL.createObjectURL(blob);
    const response = await fetch(url, {signal: AbortSignal.timeout(30000)});
    if (!response.ok) throw new Error(`读取状态 ${response.status}`);
    const mhtml = await response.text();
    if (!/MIME-Version:\s*1\.0/i.test(mhtml)) throw new Error('内容不是有效的 MHTML 网页文件。');
    port.postMessage({mhtml});
  } catch (error) {
    port.postMessage({error: `读取 Chrome 网页快照失败：${String(error?.message || error).slice(0, 240)}。请保持原网页打开后重试。`});
  } finally {
    if (url) URL.revokeObjectURL(url);
    port.close();
  }
});
