// Fetch wrapper and the live event stream for a board.

let onNoKey = null;
/** Called when a call fails with no_key. It returns true when it put something right (the server had lost this browser's settings), and the call is then tried once more. */
export function setNoKeyHandler(fn) { onNoKey = fn; }

export async function api(method, url, body) {
  try {
    return await call(method, url, body);
  } catch (e) {
    if (e.code !== 'no_key' || !onNoKey) throw e;
    let fixed = false;
    try { fixed = await onNoKey(); } catch { /* keep the original error */ }
    if (!fixed) throw e;
    return call(method, url, body);
  }
}

async function call(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const isJson = res.headers.get('content-type')?.includes('json');
  const data = isJson ? await res.json() : await res.text();
  if (!res.ok) {
    const err = new Error((isJson && data?.error) || res.statusText);
    err.code = isJson ? data?.code : 'http_' + res.status;
    err.status = res.status;
    throw err;
  }
  return data;
}

/** Follow everything that happens on a board. Returns a function that stops following. */
export function follow(boardId, onEvent) {
  const es = new EventSource(`/api/boards/${boardId}/events`);
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data));
    } catch (e) {
      console.error('bad event', e);
    }
  };
  return () => es.close();
}
